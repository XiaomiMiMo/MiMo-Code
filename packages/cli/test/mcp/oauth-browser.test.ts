import { expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { MCP } from "../../src/mcp"
import { McpOAuth } from "../../src/mcp/remote-oauth"
import { McpOAuthCallback } from "../../src/mcp/oauth-callback"
import { Bus } from "../../src/bus"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(MCP.defaultLayer, Bus.layer, CrossSpawnSpawner.defaultLayer))

function createOAuthMcpServer() {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { origin, pathname } = new URL(request.url)
      if (pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] })
      }
      if (pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        })
      }
      if (pathname === "/token") {
        return Response.json({ access_token: "test-access", token_type: "Bearer", expires_in: 3600 })
      }
      if (request.headers.get("authorization") !== "Bearer test-access") {
        return new Response(null, { status: 401 })
      }
      if (request.method !== "POST") return new Response(null, { status: 405 })
      const msg = (await request.json()) as { id?: number; method: string }
      if (msg.id == null) return new Response(null, { status: 202 })
      const result =
        msg.method === "initialize"
          ? {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "browser-test", version: "1" },
            }
          : { tools: [] }
      return Response.json({ jsonrpc: "2.0", id: msg.id, result })
    },
  })
}

it.live("BrowserOpenFailed event is published when open() throws and PKCE attempt remains completable", () =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => createOAuthMcpServer()),
      (srv) => Effect.promise(() => srv.stop(true)),
    )
    let stored: string | undefined
    const failedEvent = Promise.withResolvers<{ mcpName: string; url: string }>()
    McpOAuth.configure({
      read: () => stored,
      write: async (value) => {
        stored = value
      },
      async open() {
        throw new Error("spawn xdg-open ENOENT")
      },
    })
    yield* Effect.addFinalizer(() => Effect.promise(() => McpOAuth.reset()))

    yield* provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            `${dir}/mimocode.json`,
            JSON.stringify({
              mcp: {
                "browser-fail": {
                  type: "remote",
                  url: `${server.url.origin}/mcp`,
                  oauth: { clientId: "test-client" },
                },
              },
            }),
          ),
        )
        const bus = yield* Bus.Service
        const mcp = yield* MCP.Service
        const events: Array<{ mcpName: string; url: string }> = []
        const unsub = yield* bus.subscribeCallback(MCP.BrowserOpenFailed, (evt) => {
          events.push(evt.properties)
          failedEvent.resolve(evt.properties)
        })
        yield* Effect.addFinalizer(() => Effect.sync(unsub))

        const fiber = yield* Effect.forkChild(mcp.authenticate("browser-fail"))
        const evt = yield* Effect.promise(() => failedEvent.promise)
        expect(evt.mcpName).toBe("browser-fail")
        expect(evt.url).toContain(`${server.url.origin}/authorize`)
        expect(evt.url).toContain("code_challenge_method=S256")

        // User opens the printed URL manually; the same PKCE attempt completes cleanly.
        const params = new URL(evt.url).searchParams
        yield* Effect.promise(() => fetch(`${params.get("redirect_uri")}?code=manual-ok&state=${params.get("state")}`))
        const status = yield* Fiber.join(fiber)
        expect(status).toEqual({ status: "connected", oauth: true })
        expect(events).toHaveLength(1)
      }),
    )
  }),
)

it.live("BrowserOpenFailed event is NOT published when open() succeeds, and open() receives the authorization URL", () =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => createOAuthMcpServer()),
      (srv) => Effect.promise(() => srv.stop(true)),
    )
    let stored: string | undefined
    let openedUrl: string | undefined
    McpOAuth.configure({
      read: () => stored,
      write: async (value) => {
        stored = value
      },
      async open(url) {
        openedUrl = url
        const params = new URL(url).searchParams
        await fetch(`${params.get("redirect_uri")}?code=auto-ok&state=${params.get("state")}`)
      },
    })
    yield* Effect.addFinalizer(() => Effect.promise(() => McpOAuth.reset()))

    yield* provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            `${dir}/mimocode.json`,
            JSON.stringify({
              mcp: {
                "browser-ok": {
                  type: "remote",
                  url: `${server.url.origin}/mcp`,
                  oauth: { clientId: "test-client" },
                },
              },
            }),
          ),
        )
        const bus = yield* Bus.Service
        const mcp = yield* MCP.Service
        const events: Array<{ mcpName: string; url: string }> = []
        const unsub = yield* bus.subscribeCallback(MCP.BrowserOpenFailed, (evt) => {
          events.push(evt.properties)
        })
        yield* Effect.addFinalizer(() => Effect.sync(unsub))

        const status = yield* mcp.authenticate("browser-ok")
        expect(status).toEqual({ status: "connected", oauth: true })
        expect(openedUrl).toBeDefined()
        expect(openedUrl).toContain(`${server.url.origin}/authorize`)
        expect(events).toHaveLength(0)
        expect(McpOAuthCallback.isRunning()).toBe(false)
      }),
    )
  }),
)

it.live("noBrowser option skips open() and emits BrowserOpenFailed with the authorization URL", () =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => createOAuthMcpServer()),
      (srv) => Effect.promise(() => srv.stop(true)),
    )
    let stored: string | undefined
    let openCalled = false
    const emitted = Promise.withResolvers<{ mcpName: string; url: string }>()
    McpOAuth.configure({
      read: () => stored,
      write: async (value) => {
        stored = value
      },
      async open() {
        openCalled = true
      },
    })
    yield* Effect.addFinalizer(() => Effect.promise(() => McpOAuth.reset()))

    yield* provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            `${dir}/mimocode.json`,
            JSON.stringify({
              mcp: {
                "no-browser": {
                  type: "remote",
                  url: `${server.url.origin}/mcp`,
                  oauth: { clientId: "test-client" },
                },
              },
            }),
          ),
        )
        const bus = yield* Bus.Service
        const mcp = yield* MCP.Service
        const unsub = yield* bus.subscribeCallback(MCP.BrowserOpenFailed, (evt) => {
          emitted.resolve(evt.properties)
        })
        yield* Effect.addFinalizer(() => Effect.sync(unsub))

        const fiber = yield* Effect.forkChild(mcp.authenticate("no-browser", "auto", { noBrowser: true }))
        const evt = yield* Effect.promise(() => emitted.promise)
        expect(openCalled).toBe(false)
        expect(evt.mcpName).toBe("no-browser")
        const params = new URL(evt.url).searchParams
        yield* Effect.promise(() => fetch(`${params.get("redirect_uri")}?code=nobrowser-ok&state=${params.get("state")}`))
        expect(yield* Fiber.join(fiber)).toEqual({ status: "connected", oauth: true })
      }),
    )
  }),
)
