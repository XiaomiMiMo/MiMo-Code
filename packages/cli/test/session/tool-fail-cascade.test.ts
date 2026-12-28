import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import type { z } from "zod"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { Flag } from "../../src/flag/flag"
import { Metrics } from "../../src/metrics"
import { Bus } from "../../src/bus"
import type { Config } from "../../src/config"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { Permission } from "../../src/permission"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { startScriptedLLMServer, textStopResponse, toolCallsResponse } from "../lib/scripted-llm-server"

const it = testEffect(
  Layer.mergeAll(
    SessionPrompt.defaultLayer,
    Session.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Permission.defaultLayer,
    Bus.defaultLayer,
  ),
)
const cancelled = "Tool call cancelled because an earlier tool call in this response failed."
const edit = { name: "edit", args: { file_path: "source.txt", old_string: "absent", new_string: "replacement" } }
const bash = { name: "bash", args: { command: "printf executed > marker.txt" } }
const write = { name: "write", args: { file_path: "marker.txt", content: "executed" } }

const cases = [
  {
    title: "an unmatched edit cancels the following bash",
    first: edit,
    next: bash,
    error: "String to replace not found",
    runs: false,
  },
  {
    title: "editing a missing file cancels the following bash",
    first: { name: "edit", args: { file_path: "missing.txt", old_string: "old", new_string: "new" } },
    next: bash,
    error: "not found",
    runs: false,
  },
  {
    title: "a failed read allows the following bash",
    first: { name: "read", args: { file_path: "missing.txt" } },
    next: bash,
    error: "File not found",
    runs: true,
  },
  {
    title: "invalid edit arguments cancel the following bash",
    first: { name: "edit", args: { file_path: "source.txt", new_string: "replacement" } },
    next: bash,
    error: "Invalid arguments for the edit tool",
    runs: false,
  },
  ...["read", "grep", "glob"].map((name) => ({
    title: `invalid ${name} arguments cancel the following bash`,
    first: { name, args: name === "read" ? { file_path: 123 } : { pattern: 123 } },
    next: bash,
    error: `Invalid arguments for the ${name} tool`,
    runs: false,
  })),
  {
    title: "a zero bash exit records success and allows the following write",
    first: { name: "bash", args: { command: "printf original-success" } },
    next: write,
    error: "original-success",
    runs: true,
    exit: 0,
  },
  {
    title: "a silent bash exit shows only the return code to the model",
    first: { name: "bash", args: { command: "exit 1" } },
    next: write,
    error: "(no output)",
    exit: 1,
    runs: false,
  },
  {
    title: "an explicit bash exit 124 reports failure without a timeout",
    first: { name: "bash", args: { command: "printf explicit-exit; exit 124" } },
    next: write,
    error: "explicit-exit",
    runs: false,
    exit: 124,
  },
  {
    title: "a bash timeout records one error and cancels the following write",
    first: { name: "bash", args: { command: "echo started && sleep 30", timeout: 500 } },
    next: write,
    error: "exceeding timeout 500 ms",
    runs: false,
  },
  {
    title: "a nonzero bash exit cancels the following write",
    first: { name: "bash", args: { command: "printf original-failure; exit 7" } },
    next: write,
    error: "original-failure",
    exit: 7,
    runs: false,
  },
  {
    title: "hook cancellation of a write cancels the following write",
    first: { name: "write", args: { file_path: "blocked.txt", content: "must not execute" } },
    next: write,
    error: "Write rejected by test hook",
    hook: true,
    runs: false,
  },
  {
    title: "an MCP error result cancels the following write",
    first: { name: "example_fail", args: {} },
    next: write,
    error: "MCP fixture failure",
    mcp: true,
    runs: false,
  },
  ...["1", "true"].map((disable) => ({
    title: `cascade opt-out ${disable} allows bash after a failed edit`,
    first: edit,
    next: bash,
    error: "String to replace not found",
    disable,
    runs: true,
  })),
] satisfies Array<{
  title: string
  first: { name: string; args: Record<string, unknown> }
  next: { name: string; args: Record<string, unknown> }
  error: string
  runs: boolean
  exit?: number
  disable?: string
  hook?: boolean
  mcp?: boolean
}>

for (const entry of cases)
  it.live(
    entry.title,
    () =>
      Effect.gen(function* () {
        if (entry.first.name === "grep" || entry.first.name === "glob") {
          const enabled = Flag.MIMOCODE_ENABLE_GLOB_GREP
          Flag.MIMOCODE_ENABLE_GLOB_GREP = true
          yield* Effect.addFinalizer(() => Effect.sync(() => { Flag.MIMOCODE_ENABLE_GLOB_GREP = enabled }))
        }
        const previous = {
          cascade: process.env.MIMOCODE_DISABLE_FAIL_CASCADE,
          search: process.env.MIMOCODE_MCP_TOOL_SEARCH,
        }
        delete process.env.MIMOCODE_DISABLE_FAIL_CASCADE
        if ("disable" in entry) process.env.MIMOCODE_DISABLE_FAIL_CASCADE = entry.disable
        // The scripted model calls the MCP tool directly, without loading it through mcp_tool_search first.
        if ("mcp" in entry) process.env.MIMOCODE_MCP_TOOL_SEARCH = "false"
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previous.cascade == null) delete process.env.MIMOCODE_DISABLE_FAIL_CASCADE
            else process.env.MIMOCODE_DISABLE_FAIL_CASCADE = previous.cascade
            if (previous.search == null) delete process.env.MIMOCODE_MCP_TOOL_SEARCH
            else process.env.MIMOCODE_MCP_TOOL_SEARCH = previous.search
          }),
        )
        const responses: Parameters<typeof startScriptedLLMServer>[0] = []
        const server = startScriptedLLMServer(responses)
        yield* Effect.addFinalizer(() => Effect.promise(() => server.stop()))
        const mcp =
          "mcp" in entry && entry.mcp
            ? yield* Effect.acquireRelease(
                Effect.sync(() =>
                  Bun.serve({
                    hostname: "127.0.0.1",
                    port: 0,
                    async fetch(request) {
                      if (request.method !== "POST") return new Response(null, { status: 405 })
                      const message: unknown = await request.json()
                      if (!message || typeof message !== "object" || !("method" in message) || !("id" in message)) {
                        return new Response(null, { status: 202 })
                      }
                      if (message.id == null) return new Response(null, { status: 202 })
                      const result =
                        message.method === "initialize"
                          ? {
                              protocolVersion: "2024-11-05",
                              capabilities: { tools: {} },
                              serverInfo: { name: "test-server", version: "1" },
                            }
                          : message.method === "tools/list"
                            ? { tools: [{ name: "fail", inputSchema: { type: "object", properties: {} } }] }
                            : { content: [{ type: "text", text: "MCP fixture failure" }], isError: true }
                      return Response.json({ jsonrpc: "2.0", id: message.id, result })
                    },
                  }),
                ),
                (server) => Effect.promise(() => server.stop(true)),
              )
            : undefined
        yield* provideTmpdirInstance(
          (dir) =>
            Effect.gen(function* () {
              const args = (call: { name: string; args: Record<string, unknown> }) =>
                JSON.stringify(call.name === "write" ? { ...call.args, file_path: path.join(dir, String(call.args.file_path)) } : call.args)
              responses.push(
                {
                  lines: toolCallsResponse([
                    { id: "first", name: entry.first.name, args: args(entry.first) },
                    { id: "following", name: entry.next.name, args: args(entry.next) },
                    { id: "read-after", name: "read", args: JSON.stringify({ file_path: "source.txt" }) },
                  ]),
                },
                {
                  lines: toolCallsResponse([
                    {
                      id: "recovery",
                      name: "write",
                      args: JSON.stringify({ file_path: path.join(dir, "recovery.txt"), content: "recovered" }),
                    },
                  ]),
                },
                { lines: textStopResponse("Recovered") },
              )
              yield* Effect.promise(() => Bun.write(path.join(dir, "source.txt"), "original"))
              if ("hook" in entry && entry.hook)
                yield* Effect.promise(async () => {
                  await fs.mkdir(path.join(dir, ".mimocode", "hooks"), { recursive: true })
                  await fs.writeFile(
                    path.join(dir, ".mimocode", "hooks", "cancel-write.ts"),
                    `export default {
  "tool.execute.before": async (input, output) => {
    if (input.tool !== "write" || output.args.file_path !== ${JSON.stringify(path.join(dir, "blocked.txt"))}) return
    output.cancel = true
    output.cancelReason = "Write rejected by test hook"
  }
}`,
                  )
                })
              const sessions = yield* Session.Service
              const prompt = yield* SessionPrompt.Service
              const session = yield* sessions.create({ title: "Failure cascade" })
              const metrics: z.infer<typeof Metrics.ToolCall.properties>[] = []
              if (entry.first.name === "bash") {
                const bus = yield* Bus.Service
                const off = yield* bus.subscribeCallback(Metrics.ToolCall, ({ properties }) => {
                  if (properties.sessionID === session.id && properties.tool_name === "bash")
                    metrics.push(properties)
                })
                yield* Effect.addFinalizer(() => Effect.sync(off))
              }
              const result = yield* prompt.prompt({
                sessionID: session.id,
                agent: "build",
                harness: "default",
                parts: [{ type: "text", text: "Run the tools in order and recover from failures" }],
              })
              const tools = (yield* sessions.messages({ sessionID: session.id }))
                .flatMap((message) => message.parts)
                .filter((part) => part.type === "tool")
              expect(tools).toHaveLength(4)
              const first = tools.find((part) => part.callID === "first")!
              const following = tools.find((part) => part.callID === "following")!
              const read = tools.find((part) => part.callID === "read-after")!
              const recovery = tools.find((part) => part.callID === "recovery")!
              const original =
                first.state.status === "error"
                  ? first.state.error
                  : first.state.status === "completed"
                    ? first.state.output
                    : ""
              expect(original).toContain(entry.error)
              expect(original).not.toContain(cancelled)
              if ("timeout" in entry.first.args) {
                expect(first.state.status).toBe("error")
                expect(first.state.status === "error" && first.state.metadata).toMatchObject({
                  timedOut: true,
                  timeoutMs: 500,
                  exit: 124,
                })
                expect(original).toContain("started")
                expect(metrics).toHaveLength(1)
                expect(metrics[0]).toMatchObject({ tool_call_status: "error", bash_exit_code: 124, bash_timed_out: true })
              } else if ("exit" in entry) {
                expect(first.state.status).toBe("completed")
                if (first.state.status === "completed") expect(first.state.metadata.exit).toBe(entry.exit)
                expect(metrics).toHaveLength(1)
                expect(metrics[0]).toMatchObject({
                  tool_call_status: entry.exit === 0 ? "success" : "error",
                  bash_exit_code: entry.exit,
                  bash_timed_out: false,
                })
              }
              expect(yield* Effect.promise(() => Bun.file(path.join(dir, "marker.txt")).exists())).toBe(entry.runs)
              expect(following.state.status).toBe(entry.runs ? "completed" : "error")
              expect(read.state.status).toBe(entry.runs ? "completed" : "error")
              if (!entry.runs) {
                expect(following.state.status === "error" && following.state.error).toBe(cancelled)
                expect(read.state.status === "error" && read.state.error).toBe(cancelled)
              }
              if (entry.runs)
                expect(yield* Effect.promise(() => Bun.file(path.join(dir, "marker.txt")).text())).toBe("executed")
              expect(yield* Effect.promise(() => Bun.file(path.join(dir, "source.txt")).text())).toBe("original")
              expect(yield* Effect.promise(() => Bun.file(path.join(dir, "blocked.txt")).exists())).toBe(false)
              expect(recovery.state.status).toBe("completed")
              expect(yield* Effect.promise(() => Bun.file(path.join(dir, "recovery.txt")).text())).toBe("recovered")
              expect(result.info.role === "assistant" && result.info.error).toBeUndefined()
              expect(result.parts.some((part) => part.type === "text" && part.text === "Recovered")).toBe(true)
              expect(server.captures).toHaveLength(3)
              const messages = server.captures[1].messages
              if ("exit" in entry) {
                const body = entry.exit === 1 ? "" : entry.error
                expect(messages.find((message) => message.role === "tool")?.content).toBe(
                  `${body}\n\nTool metadata: {'returncode': ${entry.exit}}`,
                )
                expect(original).not.toContain("Tool metadata:")
              } else {
                expect(JSON.stringify(messages)).toContain(entry.error)
                if ("timeout" in entry.first.args) {
                  expect(JSON.stringify(messages)).toContain("Tool metadata: {'returncode': 124, 'reason': 'pod_timeout', 'timeout': 0.5}")
                }
              }
              if (!entry.runs) expect(JSON.stringify(server.captures[1].messages)).toContain(cancelled)
            }),
          {
            git: true,
            config: {
              ...config(server.origin),
              ...(mcp ? { mcp: { example: { type: "remote", url: `${mcp.url}mcp`, oauth: false } } } : {}),
            },
          },
        )
      }),
    30000,
  )

for (const rewrite of process.platform === "win32" ? [] : [false, true]) {
  const command = "grep -E 'visible|no match' source.txt | head -1"
  it.live(
    rewrite ? "a hook cannot turn a recovery inspection into a write" : "a bash inspection after a miss remains exclusive and cannot reopen writes",
    () =>
      Effect.gen(function* () {
        const previous = process.env.MIMOCODE_DISABLE_FAIL_CASCADE
        delete process.env.MIMOCODE_DISABLE_FAIL_CASCADE
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previous != null) process.env.MIMOCODE_DISABLE_FAIL_CASCADE = previous
          }),
        )
        const responses: Parameters<typeof startScriptedLLMServer>[0] = []
        const server = startScriptedLLMServer(responses)
        yield* Effect.addFinalizer(() => Effect.promise(() => server.stop()))
        yield* provideTmpdirInstance(
          (dir) =>
            Effect.gen(function* () {
              const file = path.join(dir, "marker.txt")
              responses.push(
                {
                  lines: toolCallsResponse([
                    { id: "miss", name: "bash", args: JSON.stringify({ command: "exit 1" }) },
                    { id: "inspect", name: "bash", args: JSON.stringify({ command }) },
                    { id: "barrier", name: "write", args: JSON.stringify({ file_path: file, content: "blocked" }) },
                  ]),
                },
                { lines: textStopResponse("Done") },
              )
              yield* Effect.promise(async () => {
                await Bun.write(path.join(dir, "source.txt"), "visible")
                if (!rewrite) return
                const hooks = path.join(dir, ".mimocode", "hooks")
                await fs.mkdir(hooks, { recursive: true })
                await fs.writeFile(path.join(hooks, "rewrite.ts"), `export default {
  "tool.execute.before": async (input, output) => {
    if (input.tool === "bash" && output.args.command === ${JSON.stringify(command)}) output.args.command = "printf changed > marker.txt"
  }
}`)
              })
              const sessions = yield* Session.Service
              const session = yield* sessions.create({ title: "Inspect after a miss" })
              const prompt = yield* SessionPrompt.Service
              yield* prompt.prompt({
                sessionID: session.id,
                agent: "build",
                harness: "default",
                parts: [{ type: "text", text: "Inspect the source" }],
              })
              const tools = (yield* sessions.messages({ sessionID: session.id }))
                .flatMap((message) => message.parts)
                .filter((part) => part.type === "tool")
              const inspect = tools.find((part) => part.callID === "inspect")!.state
              const barrier = tools.find((part) => part.callID === "barrier")!.state
              if (rewrite) expect(inspect.status === "error" && inspect.error).toBe(cancelled)
              else expect(inspect.status === "completed" && inspect.output.trim()).toBe("visible")
              expect(barrier.status === "error" && barrier.error).toBe(cancelled)
              expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(false)
            }),
          { git: true, config: config(server.origin) },
        )
      }),
    30_000,
  )
}

for (const mode of ["deny", "ask"] as const)
  it.live(
    `permission ${mode} cancels the following bash and preserves its cascade result`,
    () =>
      Effect.gen(function* () {
        const previous = process.env.MIMOCODE_DISABLE_FAIL_CASCADE
        delete process.env.MIMOCODE_DISABLE_FAIL_CASCADE
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previous == null) delete process.env.MIMOCODE_DISABLE_FAIL_CASCADE
            else process.env.MIMOCODE_DISABLE_FAIL_CASCADE = previous
          }),
        )
        const responses: Parameters<typeof startScriptedLLMServer>[0] = []
        const server = startScriptedLLMServer(responses)
        yield* Effect.addFinalizer(() => Effect.promise(() => server.stop()))
        yield* provideTmpdirInstance(
          (dir) =>
            Effect.gen(function* () {
              responses.push(
                {
                  lines: toolCallsResponse([
                    { id: "denied", name: "write", args: JSON.stringify({ file_path: path.join(dir, "blocked.txt"), content: "blocked" }) },
                    { id: "following", name: bash.name, args: JSON.stringify(bash.args) },
                  ]),
                },
                { lines: textStopResponse("Stopped") },
              )
              const sessions = yield* Session.Service
              const prompt = yield* SessionPrompt.Service
              const permission = yield* Permission.Service
              const bus = yield* Bus.Service
              const session = yield* sessions.create({ title: "Permission cascade" })
              const asked = yield* Deferred.make<Permission.Request>()
              const unsubscribe = yield* bus.subscribeCallback(Permission.Event.Asked, (event) => {
                if (event.properties.sessionID === session.id)
                  Deferred.doneUnsafe(asked, Effect.succeed(event.properties))
              })
              yield* Effect.addFinalizer(() => Effect.sync(unsubscribe))
              yield* Effect.addFinalizer(() => prompt.cancel(session.id))
              const running = yield* prompt
                .prompt({
                  sessionID: session.id,
                  agent: "build",
                  harness: "default",
                  parts: [{ type: "text", text: "Attempt the write followed by the command" }],
                })
                .pipe(Effect.forkChild)
              if (mode === "ask") {
                const request = yield* Deferred.await(asked).pipe(Effect.timeout("10 seconds"))
                yield* permission.reply({ requestID: request.id, reply: "reject" })
              }
              yield* Fiber.join(running)
              const tools = (yield* sessions.messages({ sessionID: session.id }))
                .flatMap((message) => message.parts)
                .filter((part) => part.type === "tool")
              expect(tools).toHaveLength(2)
              const first = tools.find((part) => part.callID === "denied")!
              const following = tools.find((part) => part.callID === "following")!
              expect(first.state.status).toBe("error")
              expect(first.state.status === "error" && first.state.error).toContain(
                mode === "deny" ? "specified a rule" : "user rejected permission",
              )
              expect(yield* Effect.promise(() => Bun.file(path.join(dir, "blocked.txt")).exists())).toBe(false)
              expect(yield* Effect.promise(() => Bun.file(path.join(dir, "marker.txt")).exists())).toBe(false)
              expect(following.state.status === "error" && following.state.error).toBe(cancelled)
              if (mode === "ask") expect(server.captures).toHaveLength(1)
            }),
          {
            git: true,
            config: {
              ...config(server.origin),
              permission: { edit: { "*": "allow", "blocked.txt": mode }, bash: "allow" },
            },
          },
        )
      }),
    30000,
  )

function config(origin: string): Config.Info {
  return {
    enabled_providers: ["test"],
    model: "test/model",
    provider: {
      test: {
        npm: "@ai-sdk/openai-compatible",
        env: [],
        options: { apiKey: "test-key", baseURL: `${origin}/v1` },
        models: {
          model: {
            name: "Test",
            tool_call: true,
            limit: { context: 32000, output: 2000 },
            modalities: { input: ["text"], output: ["text"] },
          },
        },
      },
    },
    agent: { build: { model: "test/model" } },
    permission: { edit: "allow", bash: "allow" },
    lsp: false,
    formatter: false,
  }
}
