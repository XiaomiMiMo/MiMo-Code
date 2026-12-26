import { describe, expect, test } from "bun:test"
import { asSchema } from "@ai-sdk/provider-utils"
import { jsonSchema, tool } from "ai"
import { Effect, Layer } from "effect"
import * as Stream from "effect/Stream"
import { Bus } from "../../src/bus"
import type { Config } from "../../src/config"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { convertMcpTool } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Provider } from "../../src/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Session } from "../../src/session"
import { LLM } from "../../src/session/llm"
import { runCandidate, type MaxStepInput } from "../../src/session/max-mode"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionProcessor } from "../../src/session/processor"
import { createStructuredOutputTool, SessionPrompt } from "../../src/session/prompt"
import { MessageID, PartID } from "../../src/session/schema"
import { TaskRegistry } from "../../src/task/registry"
import { isRecoverableError } from "../../src/tool/recoverable"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { startScriptedLLMServer, textStopResponse, toolCallResponse } from "../lib/scripted-llm-server"

const it = testEffect(
  Layer.mergeAll(
    SessionPrompt.defaultLayer,
    Session.defaultLayer,
    SessionProcessor.defaultLayer,
    TaskRegistry.defaultLayer,
    Provider.defaultLayer,
    LLM.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Permission.defaultLayer,
    Bus.layer,
  ),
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
    experimental: { enable_task_tool: true },
    permission: { "*": "allow" },
    lsp: false,
    formatter: false,
  }
}

const NON_OBJECT_TASK_CASES = [
  {
    label: "double-encoded JSON string",
    args: JSON.stringify(JSON.stringify({ operation: { action: "list" } })),
  },
  {
    label: "plain JSON string",
    args: JSON.stringify("list"),
  },
  {
    label: "whitespace-wrapped JSON string",
    args: '  "list"  ',
  },
  {
    label: "JSON array",
    args: JSON.stringify(["list"]),
  },
  {
    label: "JSON null",
    args: "null",
  },
  {
    label: "whitespace-wrapped JSON null",
    args: "  null  ",
  },
  {
    label: "JSON number",
    args: "42",
  },
  {
    label: "JSON boolean",
    args: "true",
  },
  {
    label: "malformed JSON",
    args: '{"operation": {"action": "list"',
  },
] as const

describe("session.tool-input-validation", () => {
  for (const entry of NON_OBJECT_TASK_CASES) {
    it.live(
      `recovers when second task call passes ${entry.label} without aborting the turn or duplicating T1`,
      () =>
        Effect.gen(function* () {
          const server = startScriptedLLMServer([
            // Step 1: valid task creation -> T1 (open)
            {
              lines: toolCallResponse({
                id: "call_create_t1",
                name: "task",
                args: JSON.stringify({
                  operation: { action: "create", summary: "Build storm demo" },
                }),
              }),
            },
            // Step 2: malformed/non-object second task call (mirrors ses_ffe5d5422f4d3ffeNK4klaI6Bo)
            {
              lines: toolCallResponse({
                id: "call_bad_second",
                name: "task",
                args: entry.args,
              }),
            },
            // Step 3: model receives recoverable tool error and retries with valid start(T1)
            {
              lines: toolCallResponse({
                id: "call_start_t1",
                name: "task",
                args: JSON.stringify({
                  operation: { action: "start", id: "T1" },
                }),
              }),
            },
            // Step 4: final answer
            { lines: textStopResponse("Recovered and started T1") },
          ])
          yield* Effect.addFinalizer(() => Effect.promise(() => server.stop()))

          yield* provideTmpdirInstance(
            () =>
              Effect.gen(function* () {
                const sessions = yield* Session.Service
                const prompt = yield* SessionPrompt.Service
                const tasks = yield* TaskRegistry.Service
                const session = yield* sessions.create({ title: `Non-object task input: ${entry.label}` })

                const result = yield* prompt.prompt({
                  sessionID: session.id,
                  agent: "build",
                  harness: "default",
                  parts: [{ type: "text", text: "Create T1 and start it" }],
                })

                // Turn must finish cleanly without UnknownError / ZodError
                expect(result.info.role).toBe("assistant")
                if (result.info.role === "assistant") {
                  expect(result.info.error).toBeUndefined()
                }
                expect(result.parts.some((p) => p.type === "text" && p.text === "Recovered and started T1")).toBe(true)

                // Exactly 4 model turns: create -> bad -> start -> text stop
                expect(server.captures).toHaveLength(4)

                // No hanging tool parts; every tool call is in a terminal state with record input
                const messages = yield* sessions.messages({ sessionID: session.id })
                const toolParts = messages
                  .flatMap((m) => m.parts)
                  .filter((p): p is MessageV2.ToolPart => p.type === "tool")
                expect(toolParts).toHaveLength(3)

                const createPart = toolParts.find((p) => p.callID === "call_create_t1")!
                const badPart = toolParts.find((p) => p.callID === "call_bad_second")!
                const startPart = toolParts.find((p) => p.callID === "call_start_t1")!

                expect(createPart.state.status).toBe("completed")
                expect(badPart.state.status).toBe("error")
                if (badPart.state.status === "error") {
                  expect(badPart.state.metadata?.recoverable).toBe(true)
                  expect(badPart.state.metadata?.interrupted).toBeUndefined()
                  expect(badPart.state.error).not.toContain("Tool execution aborted")
                  expect(typeof badPart.state.input).toBe("object")
                  expect(badPart.state.input).not.toBeNull()
                  expect(Array.isArray(badPart.state.input)).toBe(false)
                }
                expect(startPart.state.status).toBe("completed")

                // T1 was created once and transitioned to in_progress; no duplicate task created
                const allTasks = yield* tasks.list({ session_id: session.id, include_terminal: true })
                expect(allTasks).toHaveLength(1)
                expect(allTasks[0].id).toBe("T1")
                expect(allTasks[0].status).toBe("in_progress")
              }),
            { outsideGit: true, config: config(server.origin) },
          )
        }),
      30000,
    )
  }

  it.live("nested string operation still reaches TaskTool Zod validation and recovers cleanly", () =>
    Effect.gen(function* () {
      const server = startScriptedLLMServer([
        {
          lines: toolCallResponse({
            id: "call_nested_str",
            name: "task",
            args: JSON.stringify({
              operation: JSON.stringify({ action: "create", summary: "Should not run" }),
            }),
          }),
        },
        {
          lines: toolCallResponse({
            id: "call_valid_create",
            name: "task",
            args: JSON.stringify({
              operation: { action: "create", summary: "Valid task" },
            }),
          }),
        },
        { lines: textStopResponse("Created after fixing nested operation") },
      ])
      yield* Effect.addFinalizer(() => Effect.promise(() => server.stop()))

      yield* provideTmpdirInstance(
        () =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const prompt = yield* SessionPrompt.Service
            const tasks = yield* TaskRegistry.Service
            const session = yield* sessions.create({ title: "Nested string operation" })

            const result = yield* prompt.prompt({
              sessionID: session.id,
              agent: "build",
              harness: "default",
              parts: [{ type: "text", text: "Create a task" }],
            })

            expect(result.info.role).toBe("assistant")
            if (result.info.role === "assistant") expect(result.info.error).toBeUndefined()

            const messages = yield* sessions.messages({ sessionID: session.id })
            const toolParts = messages
              .flatMap((m) => m.parts)
              .filter((p): p is MessageV2.ToolPart => p.type === "tool")
            const bad = toolParts.find((p) => p.callID === "call_nested_str")!
            expect(bad.tool).toBe("task")
            expect(bad.state.status).toBe("error")
            if (bad.state.status === "error") {
              expect(bad.state.metadata?.recoverable).toBe(true)
              expect(bad.state.error).toContain("Invalid arguments for the task tool")
            }

            const allTasks = yield* tasks.list({ session_id: session.id, include_terminal: true })
            expect(allTasks).toHaveLength(1)
            expect(allTasks[0].summary).toBe("Valid task")
          }),
        { outsideGit: true, config: config(server.origin) },
      )
    }),
    30000,
  )

  it.live("processor handles non-object tool-call input safely even without an invalid tool registered", () =>
    Effect.gen(function* () {
      const server = startScriptedLLMServer([
        {
          lines: toolCallResponse({
            id: "call_no_invalid_tool",
            name: "custom_tool",
            args: JSON.stringify("not-an-object"),
          }),
        },
      ])
      yield* Effect.addFinalizer(() => Effect.promise(() => server.stop()))

      yield* provideTmpdirInstance(
        (dir) =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const processors = yield* SessionProcessor.Service
            const providers = yield* Provider.Service
            const session = yield* sessions.create({ title: "Processor direct non-object guard" })
            const model = yield* providers.getModel(ProviderID.make("test"), ModelID.make("model"))

            const userMsg = yield* sessions.updateMessage({
              id: MessageID.ascending(),
              role: "user",
              sessionID: session.id,
              agent: "build",
              model: { providerID: model.providerID, modelID: model.id },
              time: { created: Date.now() },
            })
            yield* sessions.updatePart({
              id: PartID.ascending(),
              messageID: userMsg.id,
              sessionID: session.id,
              type: "text",
              text: "test",
            })

            const assistantMsg: MessageV2.Assistant = {
              id: MessageID.ascending(),
              role: "assistant",
              sessionID: session.id,
              mode: "build",
              agent: "build",
              path: { cwd: dir, root: dir },
              cost: 0,
              tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.id,
              providerID: model.providerID,
              parentID: userMsg.id,
              time: { created: Date.now() },
              finish: "end_turn",
            }
            yield* sessions.updateMessage(assistantMsg)

            const proc = yield* processors.create({
              assistantMessage: assistantMsg,
              sessionID: session.id,
              model,
            })

            let executed = false
            // Deliberately register tool WITHOUT validate and WITHOUT `invalid` tool,
            // simulating an upstream caller or provider emitting a raw non-object tool-call input.
            const customTool = tool({
              description: "Custom tool",
              inputSchema: jsonSchema({
                type: "object",
                properties: { x: { type: "number" } },
              }),
              async execute() {
                executed = true
                return { title: "ok", output: "ok", metadata: {} }
              },
            })

            const outcome = yield* proc.process({
              user: userMsg,
              sessionID: session.id,
              model,
              agent: {
                name: "build",
                mode: "primary",
                options: {},
                permission: [{ permission: "*", pattern: "*", action: "allow" }],
              },
              system: [],
              messages: [{ role: "user", content: "run custom_tool" }],
              tools: { custom_tool: customTool },
              activeTools: ["custom_tool"],
            })

            expect(outcome).toBe("continue")
            expect(proc.message.error).toBeUndefined()
            expect(executed).toBe(true)

            const parts = MessageV2.parts(assistantMsg.id).filter(
              (p): p is MessageV2.ToolPart => p.type === "tool",
            )
            expect(parts).toHaveLength(1)
            expect(parts[0].state.status).toBe("completed")
            expect(typeof parts[0].state.input).toBe("object")
            expect(parts[0].state.input).not.toBeNull()
            expect(Array.isArray(parts[0].state.input)).toBe(false)
          }),
        { outsideGit: true, config: config(server.origin) },
      )
    }),
    30000,
  )

  it.live("validated tool without registered invalid sentinel rejects non-object input without executing tool", () =>
    Effect.gen(function* () {
      const server = startScriptedLLMServer([
        {
          lines: toolCallResponse({
            id: "call_validated_no_invalid",
            name: "guarded_tool",
            args: JSON.stringify("still-not-an-object"),
          }),
        },
      ])
      yield* Effect.addFinalizer(() => Effect.promise(() => server.stop()))

      yield* provideTmpdirInstance(
        (dir) =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const processors = yield* SessionProcessor.Service
            const providers = yield* Provider.Service
            const { ToolCompat } = yield* Effect.promise(() => import("../../src/util"))
            const session = yield* sessions.create({ title: "Validated tool without invalid sentinel" })
            const model = yield* providers.getModel(ProviderID.make("test"), ModelID.make("model"))

            const userMsg = yield* sessions.updateMessage({
              id: MessageID.ascending(),
              role: "user",
              sessionID: session.id,
              agent: "build",
              model: { providerID: model.providerID, modelID: model.id },
              time: { created: Date.now() },
            })
            yield* sessions.updatePart({
              id: PartID.ascending(),
              messageID: userMsg.id,
              sessionID: session.id,
              type: "text",
              text: "test",
            })

            const assistantMsg: MessageV2.Assistant = {
              id: MessageID.ascending(),
              role: "assistant",
              sessionID: session.id,
              mode: "build",
              agent: "build",
              path: { cwd: dir, root: dir },
              cost: 0,
              tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.id,
              providerID: model.providerID,
              parentID: userMsg.id,
              time: { created: Date.now() },
              finish: "end_turn",
            }
            yield* sessions.updateMessage(assistantMsg)

            const proc = yield* processors.create({
              assistantMessage: assistantMsg,
              sessionID: session.id,
              model,
            })

            let executed = false
            const guardedTool = tool({
              description: "Guarded tool",
              inputSchema: jsonSchema(
                { type: "object", properties: { x: { type: "number" } } },
                { validate: ToolCompat.validateObjectToolInput },
              ),
              async execute() {
                executed = true
                return { title: "ok", output: "ok", metadata: {} }
              },
            })

            const outcome = yield* proc.process({
              user: userMsg,
              sessionID: session.id,
              model,
              agent: {
                name: "build",
                mode: "primary",
                options: {},
                permission: [{ permission: "*", pattern: "*", action: "allow" }],
              },
              system: [],
              messages: [{ role: "user", content: "run guarded_tool" }],
              tools: { guarded_tool: guardedTool },
              activeTools: ["guarded_tool"],
            })

            expect(outcome).toBe("continue")
            expect(proc.message.error).toBeUndefined()
            expect(executed).toBe(false)

            const parts = MessageV2.parts(assistantMsg.id).filter(
              (p): p is MessageV2.ToolPart => p.type === "tool",
            )
            expect(parts).toHaveLength(1)
            expect(parts[0].state.status).toBe("error")
            if (parts[0].state.status === "error") {
              expect(parts[0].state.metadata?.recoverable).toBe(true)
              expect(parts[0].state.error).toContain("Expected JSON object for tool input, received string")
              expect(parts[0].state.input).toEqual({ raw: "still-not-an-object" })
            }
          }),
        { outsideGit: true, config: config(server.origin) },
      )
    }),
    30000,
  )

  it.live("exec tool receiving a JSON-encoded string triggers repairToolCall and wraps into { code }", () =>
    Effect.gen(function* () {
      const server = startScriptedLLMServer([
        {
          lines: toolCallResponse({
            id: "call_exec_json_str",
            name: "exec",
            args: JSON.stringify("return 40 + 2"),
          }),
        },
      ])
      yield* Effect.addFinalizer(() => Effect.promise(() => server.stop()))

      yield* provideTmpdirInstance(
        (dir) =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const processors = yield* SessionProcessor.Service
            const providers = yield* Provider.Service
            const { ToolCompat } = yield* Effect.promise(() => import("../../src/util"))
            const session = yield* sessions.create({ title: "Exec JSON string repair" })
            const model = yield* providers.getModel(ProviderID.make("test"), ModelID.make("model"))

            const userMsg = yield* sessions.updateMessage({
              id: MessageID.ascending(),
              role: "user",
              sessionID: session.id,
              agent: "build",
              model: { providerID: model.providerID, modelID: model.id },
              time: { created: Date.now() },
            })
            yield* sessions.updatePart({
              id: PartID.ascending(),
              messageID: userMsg.id,
              sessionID: session.id,
              type: "text",
              text: "test",
            })

            const assistantMsg: MessageV2.Assistant = {
              id: MessageID.ascending(),
              role: "assistant",
              sessionID: session.id,
              mode: "build",
              agent: "build",
              path: { cwd: dir, root: dir },
              cost: 0,
              tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: model.id,
              providerID: model.providerID,
              parentID: userMsg.id,
              time: { created: Date.now() },
              finish: "end_turn",
            }
            yield* sessions.updateMessage(assistantMsg)

            const proc = yield* processors.create({
              assistantMessage: assistantMsg,
              sessionID: session.id,
              model,
            })

            let receivedArgs: unknown
            const execTool = tool({
              description: "Exec tool",
              inputSchema: jsonSchema(
                { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
                { validate: ToolCompat.validateObjectToolInput },
              ),
              async execute(args) {
                receivedArgs = args
                return { title: "exec", output: "42", metadata: {} }
              },
            })

            const outcome = yield* proc.process({
              user: userMsg,
              sessionID: session.id,
              model,
              agent: {
                name: "build",
                mode: "primary",
                options: {},
                permission: [{ permission: "*", pattern: "*", action: "allow" }],
              },
              system: [],
              messages: [{ role: "user", content: "run exec" }],
              tools: { exec: execTool },
              activeTools: ["exec"],
            })

            expect(outcome).toBe("continue")
            expect(proc.message.error).toBeUndefined()
            expect(receivedArgs).toEqual({ code: "return 40 + 2" })

            const parts = MessageV2.parts(assistantMsg.id).filter(
              (p): p is MessageV2.ToolPart => p.type === "tool",
            )
            expect(parts).toHaveLength(1)
            expect(parts[0].state.status).toBe("completed")
            expect(parts[0].state.input).toEqual({ code: "return 40 + 2" })
          }),
        { outsideGit: true, config: config(server.origin) },
      )
    }),
    30000,
  )

  test("convertMcpTool validates top-level object inputs and fails closed on non-object execute calls", async () => {
    let callCount = 0
    let sentArguments: unknown
    const fakeClient = {
      callTool: async (params: { name: string; arguments: Record<string, unknown> }) => {
        callCount++
        sentArguments = params.arguments
        return { content: [{ type: "text", text: "ok" }] }
      },
    }
    const mcpTool = convertMcpTool(
      {
        name: "ping",
        description: "Ping",
        inputSchema: { type: "object", properties: { host: { type: "string" } } },
      },
      fakeClient as never,
    )

    const schema = asSchema(mcpTool.inputSchema)
    expect(schema.validate).toBeDefined()
    expect((await schema.validate!({ host: "localhost" })).success).toBe(true)
    expect((await schema.validate!("localhost")).success).toBe(false)
    expect((await schema.validate!(["localhost"])).success).toBe(false)
    expect((await schema.validate!(null)).success).toBe(false)

    // Omitted (undefined) args default to {} for zero-argument tools
    await mcpTool.execute!(undefined, {
      toolCallId: "mcp_call_undef",
      messages: [],
      abortSignal: new AbortController().signal,
    })
    expect(callCount).toBe(1)
    expect(sentArguments).toEqual({})

    // Explicit non-object arguments must fail closed with RecoverableError and NOT call remote MCP tool
    for (const bad of ["not-an-object", ["a"], null, 42]) {
      let caught: unknown
      try {
        await mcpTool.execute!(bad as never, {
          toolCallId: "mcp_call_bad",
          messages: [],
          abortSignal: new AbortController().signal,
        })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeDefined()
      expect(isRecoverableError(caught)).toBe(true)
    }
    expect(callCount).toBe(1)
  })

  test("createStructuredOutputTool preserves typeless non-object JSON schemas", async () => {
    for (const [schemaObj, validValue] of [
      [{ enum: ["yes", "no"] }, "yes"],
      [{ const: "ok" }, "ok"],
      [{ oneOf: [{ type: "string" }, { type: "number" }] }, 42],
      [{ anyOf: [{ type: "object", properties: { a: { type: "string" } } }, { type: "null" }] }, null],
    ] as const) {
      const outputTool = createStructuredOutputTool({
        schema: schemaObj as Record<string, any>,
        onSuccess: () => true,
      })
      const schema = asSchema(outputTool.inputSchema)
      if (schema.validate) {
        const res = await schema.validate(validValue)
        expect(res.success).toBe(true)
      }
    }

    // Object-typed structured output schema still rejects non-object inputs
    const objTool = createStructuredOutputTool({
      schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
      onSuccess: () => true,
    })
    const objSchema = asSchema(objTool.inputSchema)
    expect(objSchema.validate).toBeDefined()
    expect((await objSchema.validate!("not-an-object")).success).toBe(false)
    expect((await objSchema.validate!({ title: "ok" })).success).toBe(true)
  })

  test("MaxMode.runCandidate disqualifies candidates that emit an invalid: true tool call", async () => {
    const mkInput = (events: LLM.Event[]): MaxStepInput => ({
      handle: {} as any,
      llm: {
        buildSystemArray: () => Effect.succeed([]),
        stream: () => Stream.fromIterable(events),
      } as unknown as LLM.Interface,
      user: {} as any,
      agent: {} as any,
      model: {} as any,
      sessionID: "ses_max_invalid",
      system: [],
      messages: [],
      tools: {},
    })

    // All-invalid candidate must return null rather than masquerading as text-only
    const onlyInvalid = await Effect.runPromise(
      runCandidate(
        mkInput([
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "task",
            input: "bad",
            invalid: true,
          } as unknown as LLM.Event,
          { type: "finish-step", finishReason: "tool-calls", usage: { inputTokens: 1, outputTokens: 1 } } as LLM.Event,
        ]),
        0,
      ),
    )
    expect(onlyInvalid).toBeNull()

    // Mixed valid + invalid candidate must also be disqualified so the failed call is not silently dropped
    const mixed = await Effect.runPromise(
      runCandidate(
        mkInput([
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "read",
            input: { file_path: "a.ts" },
          } as unknown as LLM.Event,
          {
            type: "tool-call",
            toolCallId: "c2",
            toolName: "task",
            input: "bad",
            invalid: true,
          } as unknown as LLM.Event,
          { type: "finish-step", finishReason: "tool-calls", usage: { inputTokens: 1, outputTokens: 1 } } as LLM.Event,
        ]),
        1,
      ),
    )
    expect(mixed).toBeNull()
  })

  it.live("processor.replay fails closed on non-object tool input without executing tool and tolerates malformed providerMetadata", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const processors = yield* SessionProcessor.Service
          const providers = yield* Provider.Service
          const session = yield* sessions.create({ title: "Replay malformed metadata guard" })
          const model = yield* providers.getModel(ProviderID.make("test"), ModelID.make("model"))

          const userMsg = yield* sessions.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: session.id,
            agent: "build",
            model: { providerID: model.providerID, modelID: model.id },
            time: { created: Date.now() },
          })
          const assistantMsg: MessageV2.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            sessionID: session.id,
            mode: "build",
            agent: "build",
            path: { cwd: dir, root: dir },
            cost: 0,
            tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: model.id,
            providerID: model.providerID,
            parentID: userMsg.id,
            time: { created: Date.now() },
            finish: "end_turn",
          }
          yield* sessions.updateMessage(assistantMsg)

          const proc = yield* processors.create({
            assistantMessage: assistantMsg,
            sessionID: session.id,
            model,
          })

          const executedInputs: unknown[] = []
          const outcome = yield* proc.replay({
            reasoning: "thinking",
            reasoningMetadata: ["bad-array-meta"] as unknown as Record<string, any>,
            text: "hello",
            textMetadata: null as unknown as Record<string, any>,
            toolCalls: [
              {
                toolCallId: "replay_call_bad",
                toolName: "echo",
                input: "non-object-input" as unknown as Record<string, any>,
                providerMetadata: ["bad-tool-meta"] as unknown as Record<string, any>,
              },
              {
                toolCallId: "replay_call_ok",
                toolName: "echo",
                input: { msg: "ok" },
                providerMetadata: ["bad-tool-meta"] as unknown as Record<string, any>,
              },
            ],
            finishReason: "tool-calls",
            tools: {
              echo: {
                async execute(args: unknown) {
                  executedInputs.push(args)
                  return { title: "echo", output: "ok", metadata: {} }
                },
              },
            },
            messages: [{ role: "user", content: "hi" }],
          })

          expect(outcome).toBe("continue")
          expect(proc.message.error).toBeUndefined()
          // Non-object call must NOT invoke execute; valid call executes with the exact object
          expect(executedInputs).toEqual([{ msg: "ok" }])

          const parts = MessageV2.parts(assistantMsg.id).filter(
            (p): p is MessageV2.ToolPart => p.type === "tool",
          )
          expect(parts).toHaveLength(2)
          const badPart = parts.find((p) => p.callID === "replay_call_bad")!
          const okPart = parts.find((p) => p.callID === "replay_call_ok")!
          expect(badPart.state.status).toBe("error")
          if (badPart.state.status === "error") {
            expect(badPart.state.metadata?.recoverable).toBe(true)
            expect(badPart.state.input).toEqual({ raw: "non-object-input" })
            expect(badPart.state.error).toContain("Expected JSON object for tool input, received string")
          }
          expect(okPart.state.status).toBe("completed")
          expect(okPart.state.input).toEqual({ msg: "ok" })
        }),
      { outsideGit: true, config: config("http://127.0.0.1:1") },
    ),
    30000,
  )
})
