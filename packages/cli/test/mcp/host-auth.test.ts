import { expect } from "bun:test"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import path from "node:path"
import { Flock } from "@mimo-ai/shared/util/flock"
import { Effect } from "effect"
import { Global } from "../../src/global"
import { HostMcpAuth, McpAuth, type HostMcpCredentials } from "../../src/mcp/auth"
import { McpOAuthProvider } from "../../src/mcp/oauth-provider"
import { testEffect } from "../lib/effect"

const it = testEffect(McpAuth.defaultLayer)
const serverUrl = "https://mcp.example.test/api"

it.live("credential promotion, rollback and cleanup serialize with another connector's OAuth refresh", () =>
  Effect.gen(function* () {
    const auth = yield* McpAuth.Service
    const live = randomUUID()
    const candidate = randomUUID()
    const other = randomUUID()
    const provider = new McpOAuthProvider(other, serverUrl, {}, { onRedirect() {} }, auth)
    yield* Effect.addFinalizer(() => Effect.all([auth.remove(live), auth.remove(candidate), auth.remove(other)]))
    yield* auth.updateTokens(live, { accessToken: "old" }, serverUrl)
    yield* auth.updateTokens(candidate, { accessToken: "candidate" }, serverUrl)
    yield* auth.updateTokens(other, { accessToken: "original" }, serverUrl)

    const [before] = yield* Effect.promise(() =>
      Promise.all([
        HostMcpAuth.withCredentials((credentials) => {
          const backup = credentials.snapshot(live)
          expect(credentials.validate(candidate, "https://different.example.test")).toBe(false)
          expect(() =>
            credentials.promote({ from: candidate, to: live, serverUrl: "https://different.example.test" }),
          ).toThrow()
          credentials.promote({ from: candidate, to: live, serverUrl })
          return backup
        }),
        provider.saveTokens({ access_token: "first-refresh", token_type: "Bearer" }),
      ]),
    )
    expect((yield* auth.get(live))?.tokens?.accessToken).toBe("candidate")
    expect((yield* auth.get(other))?.tokens?.accessToken).toBe("first-refresh")

    let ended: HostMcpCredentials | undefined
    yield* Effect.promise(() =>
      Promise.all([
        provider.saveTokens({ access_token: "second-refresh", token_type: "Bearer" }),
        HostMcpAuth.withCredentials((credentials) => {
          ended = credentials
          credentials.restore(live, before)
          credentials.remove(candidate)
        }),
      ]),
    )
    expect((yield* auth.get(live))?.tokens?.accessToken).toBe("old")
    expect((yield* auth.get(other))?.tokens?.accessToken).toBe("second-refresh")
    expect(yield* auth.get(candidate)).toBeUndefined()
    expect(() => ended!.remove(other)).toThrow("lease has ended")
  }),
)

it.live("a CLI process refreshing another connector waits on the embedded host's credential lock", () =>
  Effect.gen(function* () {
    const auth = yield* McpAuth.Service
    const other = randomUUID()
    const candidate = randomUUID()
    const live = randomUUID()
    yield* Effect.addFinalizer(() => Effect.all([auth.remove(live), auth.remove(candidate), auth.remove(other)]))
    yield* auth.updateTokens(other, { accessToken: "old-other" }, serverUrl)
    yield* auth.updateTokens(candidate, { accessToken: "candidate" }, serverUrl)

    yield* Effect.promise(async () => {
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
        import { Effect } from "effect"
        import { McpAuth } from "./src/mcp/auth"
        import { McpOAuthProvider } from "./src/mcp/oauth-provider"
        const operation = McpAuth.Service.use((auth) => Effect.promise(() =>
          new McpOAuthProvider(process.env.MCP_TEST_NAME, process.env.MCP_TEST_URL, {}, { onRedirect() {} }, auth)
            .saveTokens({ access_token: "cli-refresh", token_type: "Bearer" })))
        console.log("ready")
        await Bun.stdin.text()
        console.log("refreshing")
        await Effect.runPromise(operation.pipe(Effect.provide(McpAuth.defaultLayer)))
      `,
        ],
        {
          cwd: path.join(import.meta.dir, "../.."),
          env: { ...process.env, MCP_TEST_NAME: other, MCP_TEST_URL: serverUrl },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      try {
        const output = child.stdout.getReader()
        const nextLine = async () => new TextDecoder().decode((await output.read()).value).trim()
        expect(await nextLine()).toBe("ready")
        const lock = await Flock.acquire("mcp-auth", { dir: path.join(Global.Path.data, "locks") })
        let promotion: Promise<void>
        try {
          child.stdin.end()
          expect(await nextLine()).toBe("refreshing")
          promotion = HostMcpAuth.withCredentials((credentials) => {
            credentials.promote({ from: candidate, to: live, serverUrl })
            credentials.remove(candidate)
          })
          expect(await Promise.race([child.exited, delay(150, "locked")])).toBe("locked")
        } finally {
          await lock.release()
        }
        await promotion
        const code = await child.exited
        if (code !== 0) throw new Error(await new Response(child.stderr).text())
      } finally {
        child.kill()
        await child.exited
      }
    })
    expect((yield* auth.get(live))?.tokens?.accessToken).toBe("candidate")
    expect((yield* auth.get(other))?.tokens?.accessToken).toBe("cli-refresh")
    expect(yield* auth.get(candidate)).toBeUndefined()
  }),
)
