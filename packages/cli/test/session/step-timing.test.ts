import { NodeFileSystem } from "@effect/platform-node"
import { tool } from "ai"
import { expect } from "bun:test"
import { Deferred, Duration, Effect, Layer } from "effect"
import z from "zod"
import type { Agent } from "../../src/agent/agent"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { Metrics } from "../../src/metrics"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider } from "../../src/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Session } from "../../src/session"
import { LLM } from "../../src/session/llm"
import { MaxMode } from "../../src/session/max-mode"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionProcessor } from "../../src/session/processor"
import { MessageID, PartID } from "../../src/session/schema"
import { SessionRunState } from "../../src/session/run-state"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary } from "../../src/session/summary"
import { Snapshot } from "../../src/snapshot"
import { Log } from "../../src/util"
import { provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { httpError, raw, TestLLMServer } from "../lib/llm-server"

void Log.init({ print: false })

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
    recordSessionDiff: () => Effect.succeed([]),
  }),
)

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

function providerCfg(url: string, extra?: Record<string, unknown>) {
  return {
    provider: {
      test: {
        name: "Test",
        id: "test",
        env: [],
        npm: "@ai-sdk/openai-compatible",
        models: {
          "test-model": {
            id: "test-model",
            name: "Test Model",
            attachment: false,
            reasoning: true,
            temperature: false,
            tool_call: true,
            release_date: "2025-01-01",
            limit: { context: 100000, output: 10000 },
            cost: { input: 0, output: 0 },
            options: {},
          },
        },
        options: {
          apiKey: "test-key",
          baseURL: url,
        },
      },
    },
    ...extra,
  }
}

function agent(): Agent.Info {
  return {
    name: "build",
    mode: "primary",
    options: {},
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
  }
}

const status = SessionStatus.layer.pipe(Layer.provideMerge(Bus.layer))
const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
const deps = Layer.mergeAll(
  Session.defaultLayer,
  SessionRunState.defaultLayer,
  Snapshot.defaultLayer,
  AgentSvc.defaultLayer,
  Permission.defaultLayer,
  Plugin.defaultLayer,
  Config.defaultLayer,
  LLM.defaultLayer,
  Provider.defaultLayer,
  status,
).pipe(Layer.provideMerge(infra))
const env = Layer.mergeAll(
  TestLLMServer.layer,
  SessionProcessor.layer.pipe(Layer.provide(summary), Layer.provideMerge(deps)),
)

const it = testEffect(env)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Creates a gate that opens `ms` after TestLLMServer receives the `hitCount`-th request. */
const delayAfterRequest = (llm: { readonly wait: (count: number) => Effect.Effect<void> }, ms: number, hitCount = 1) =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>()
    yield* Effect.forkScoped(
      llm.wait(hitCount).pipe(
        Effect.andThen(Effect.sleep(Duration.millis(ms))),
        Effect.andThen(Deferred.succeed(release, undefined)),
      ),
    )
    return Effect.runPromise(Deferred.await(release))
  })

function sseChunk(delta: Record<string, unknown>, finish?: string, usage?: { input: number; output: number }) {
  return {
    id: "chatcmpl-timing",
    object: "chat.completion.chunk",
    choices: [
      {
        delta,
        ...(finish ? { finish_reason: finish } : {}),
      },
    ],
    ...(usage
      ? {
          usage: {
            prompt_tokens: usage.input,
            completion_tokens: usage.output,
            total_tokens: usage.input + usage.output,
          },
        }
      : {}),
  }
}

const setupTurn = Effect.fn("TestTiming.setupTurn")(function* (dir: string, text: string) {
  const processors = yield* SessionProcessor.Service
  const session = yield* Session.Service
  const provider = yield* Provider.Service
  const chat = yield* session.create({})
  const parent = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID: chat.id,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: parent.id,
    sessionID: chat.id,
    type: "text",
    text,
  })
  const message: MessageV2.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    sessionID: chat.id,
    mode: "build",
    agent: "build",
    path: { cwd: dir, root: dir },
    cost: 0,
    tokens: {
      total: 0,
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    modelID: ref.modelID,
    providerID: ref.providerID,
    parentID: parent.id,
    time: { created: Date.now() },
  }
  yield* session.updateMessage(message)
  const model = yield* provider.getModel(ref.providerID, ref.modelID)
  const handle = yield* processors.create({ assistantMessage: message, sessionID: chat.id, model })
  return { chat, parent, message, model, handle, session }
})

it.live("separates TTFT from decode duration on a delayed first-token SSE stream", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const calls: Array<{ ttft_ms?: number; latency_ms: number }> = []
        yield* bus.subscribeCallback(Metrics.ModelCall, (evt) => {
          calls.push({ ttft_ms: evt.properties.ttft_ms, latency_ms: evt.properties.latency_ms })
        })

        // Delay before first non-empty token delta -> TTFT >= 150ms, decode stays short
        const gate = yield* delayAfterRequest(llm, 200)
        yield* llm.push(
          raw({
            head: [sseChunk({ role: "assistant" })],
            wait: gate,
            tail: [
              sseChunk({ content: "hello world" }),
              sseChunk({}, "stop", { input: 20, output: 50 }),
            ],
          }),
        )

        const { chat, parent, message, model, handle } = yield* setupTurn(dir, "hi")
        const res = yield* handle.process({
          user: parent,
          sessionID: chat.id,
          model,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "hi" }],
          tools: {},
        })
        expect(res).toBe("continue")

        const saved = MessageV2.get({ sessionID: chat.id, messageID: message.id })
        expect(saved.info.role).toBe("assistant")
        if (saved.info.role !== "assistant") throw new Error("expected assistant")
        expect(saved.info.timing?.ttftMs).toBeGreaterThanOrEqual(150)
        // Single-chunk tail may complete within <1ms (decodeMs omitted as unavailable) or a few ms
        if (saved.info.timing?.decodeMs !== undefined) {
          expect(saved.info.timing.decodeMs).toBeLessThan(150)
        }

        const stepFinish = saved.parts.find((p): p is MessageV2.StepFinishPart => p.type === "step-finish")
        expect(stepFinish?.timing).toEqual(saved.info.timing)
        expect(calls).toHaveLength(1)
        expect(calls[0].ttft_ms).toBe(saved.info.timing!.ttftMs)
        expect(calls[0].latency_ms).toBeGreaterThanOrEqual(150)
      }),
    { config: (url) => providerCfg(url) },
  ),
)

it.live("captures decode duration across streaming chunks and starts TTFT on first reasoning delta", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const gate = yield* delayAfterRequest(llm, 200)
        yield* llm.push(
          raw({
            head: [sseChunk({ role: "assistant" }), sseChunk({ reasoning_content: "step 1 " })],
            wait: gate,
            tail: [
              sseChunk({ content: "final answer" }),
              sseChunk({}, "stop", { input: 15, output: 80 }),
            ],
          }),
        )

        const { chat, parent, message, model, handle } = yield* setupTurn(dir, "think")
        yield* handle.process({
          user: parent,
          sessionID: chat.id,
          model,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "think" }],
          tools: {},
        })

        const saved = MessageV2.get({ sessionID: chat.id, messageID: message.id })
        if (saved.info.role !== "assistant") throw new Error("expected assistant")
        expect(saved.info.timing?.decodeMs).toBeGreaterThanOrEqual(150)
        if (saved.info.timing?.ttftMs !== undefined) {
          expect(saved.info.timing.ttftMs).toBeLessThan(saved.info.timing.decodeMs!)
        }
      }),
    { config: (url) => providerCfg(url) },
  ),
)

it.live("excludes local tool execution duration from decodeMs and ModelCall latency_ms", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const calls: Array<{ ttft_ms?: number; latency_ms: number }> = []
        yield* bus.subscribeCallback(Metrics.ModelCall, (evt) => {
          calls.push({ ttft_ms: evt.properties.ttft_ms, latency_ms: evt.properties.latency_ms })
        })

        // Provider emits tool call over ~80ms, then finishes streaming.
        // Local tool execute then blocks for 320ms.
        const gate = yield* delayAfterRequest(llm, 80)
        yield* llm.push(
          raw({
            head: [
              sseChunk({ role: "assistant" }),
              sseChunk({
                tool_calls: [
                  {
                    index: 0,
                    id: "call_slow_1",
                    type: "function",
                    function: { name: "slow_tool", arguments: "" },
                  },
                ],
              }),
            ],
            wait: gate,
            tail: [
              sseChunk({
                tool_calls: [{ index: 0, function: { arguments: '{"x":1}' } }],
              }),
              sseChunk({}, "tool_calls", { input: 20, output: 40 }),
            ],
          }),
        )

        const { chat, parent, message, model, handle } = yield* setupTurn(dir, "run slow tool")
        yield* handle.process({
          user: parent,
          sessionID: chat.id,
          model,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "run slow tool" }],
          tools: {
            slow_tool: tool({
              description: "sleeps locally",
              inputSchema: z.object({ x: z.number() }),
              execute: async () => {
                await sleep(320)
                return { title: "done", output: "ok", metadata: {} }
              },
            }),
          },
        })

        const saved = MessageV2.get({ sessionID: chat.id, messageID: message.id })
        if (saved.info.role !== "assistant") throw new Error("expected assistant")
        // Total wall time includes the 320ms local tool execution
        expect(saved.info.time.completed! - saved.info.time.created).toBeGreaterThanOrEqual(320)
        // Decode duration and model latency must exclude the 320ms local tool execution
        expect(saved.info.timing?.decodeMs).toBeGreaterThanOrEqual(50)
        expect(saved.info.timing!.decodeMs!).toBeLessThan(280)
        expect(calls).toHaveLength(1)
        expect(calls[0].latency_ms).toBeLessThan(300)
      }),
    { config: (url) => providerCfg(url) },
  ),
)

it.live("does not leak failed request-retry backoff into winning attempt TTFT", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        yield* llm.push(
          httpError(503, { error: { message: "overloaded" } }),
          raw({
            head: [sseChunk({ role: "assistant" }), sseChunk({ content: "recovered" })],
            tail: [sseChunk({}, "stop", { input: 10, output: 20 })],
          }),
        )

        const { chat, parent, message, model, handle } = yield* setupTurn(dir, "retry me")
        yield* handle.process({
          user: parent,
          sessionID: chat.id,
          model,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "retry me" }],
          tools: {},
        })

        const saved = MessageV2.get({ sessionID: chat.id, messageID: message.id })
        if (saved.info.role !== "assistant") throw new Error("expected assistant")
        // Retry backoff was 320ms, so total wall time >= 300ms, while winning attempt TTFT stays well below backoff
        expect(saved.info.time.completed! - saved.info.time.created).toBeGreaterThanOrEqual(290)
        if (saved.info.timing?.ttftMs !== undefined) {
          expect(saved.info.timing.ttftMs).toBeLessThan(240)
        }
      }),
    {
      config: (url) =>
        providerCfg(url, {
          retry: { server: { initialDelayMs: 320, jitterRatio: 0 } },
        }),
    },
  ),
)

it.live("resets timing across stream-phase StreamIncompleteError retry", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        // Attempt 1: sends delayed partial chunk and closes without finish_reason -> StreamIncompleteError
        const failedGate = yield* delayAfterRequest(llm, 220, 1)
        // Attempt 2: completes immediately after short retry backoff
        yield* llm.push(
          raw({
            head: [sseChunk({ role: "assistant" }), sseChunk({ content: "partial " })],
            wait: failedGate,
            tail: [sseChunk({ content: "cut off" })],
          }),
          raw({
            head: [sseChunk({ role: "assistant" }), sseChunk({ content: "clean final answer" })],
            tail: [sseChunk({}, "stop", { input: 10, output: 25 })],
          }),
        )

        const { chat, parent, message, model, handle } = yield* setupTurn(dir, "incomplete stream")
        const res = yield* handle.process({
          user: parent,
          sessionID: chat.id,
          model,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "incomplete stream" }],
          tools: {},
        })
        expect(res).toBe("continue")

        const saved = MessageV2.get({ sessionID: chat.id, messageID: message.id })
        if (saved.info.role !== "assistant") throw new Error("expected assistant")
        // Attempt 1's 220ms decode + 100ms stream-retry backoff must not leak into attempt 2's timing
        expect(saved.info.time.completed! - saved.info.time.created).toBeGreaterThanOrEqual(280)
        if (saved.info.timing?.decodeMs !== undefined) {
          expect(saved.info.timing.decodeMs).toBeLessThan(180)
        }
        if (saved.info.timing?.ttftMs !== undefined) {
          expect(saved.info.timing.ttftMs).toBeLessThan(180)
        }
      }),
    {
      config: (url) =>
        providerCfg(url, {
          retry: { stream: { initialDelayMs: 100, jitterRatio: 0 } },
        }),
    },
  ),
)

it.live("propagates winning candidate timing end-to-end through MaxMode.runMaxStep", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const llmSvc = yield* LLM.Service
        // 2 candidates (both wait 160ms before first token) + 1 judge choosing candidate 1
        const candGate1 = yield* delayAfterRequest(llm, 160, 1)
        const candGate2 = yield* delayAfterRequest(llm, 160, 2)
        yield* llm.pushMatch(
          (hit) => !JSON.stringify(hit.body).includes("Candidate 1"),
          raw({
            head: [sseChunk({ role: "assistant" })],
            wait: candGate1,
            tail: [sseChunk({ content: "candidate A" }), sseChunk({}, "stop", { input: 10, output: 30 })],
          }),
          raw({
            head: [sseChunk({ role: "assistant" })],
            wait: candGate2,
            tail: [sseChunk({ content: "candidate B" }), sseChunk({}, "stop", { input: 10, output: 45 })],
          }),
        )
        yield* llm.pushMatch(
          (hit) => JSON.stringify(hit.body).includes("Candidate 1"),
          raw({
            head: [sseChunk({ role: "assistant" }), sseChunk({ content: "1" })],
            tail: [sseChunk({}, "stop", { input: 50, output: 5 })],
          }),
        )

        const { chat, parent, message, model, handle } = yield* setupTurn(dir, "max mode e2e")
        const res = yield* MaxMode.runMaxStep({
          handle,
          llm: llmSvc,
          user: parent,
          agent: agent(),
          model,
          sessionID: chat.id,
          system: [],
          messages: [{ role: "user", content: "max mode e2e" }],
          tools: {},
          candidates: 2,
        })
        expect(res).toBe("continue")

        const saved = MessageV2.get({ sessionID: chat.id, messageID: message.id })
        if (saved.info.role !== "assistant") throw new Error("expected assistant")
        // Winner's real TTFT (>= 120ms) propagated from runCandidate -> runMaxStep -> handle.replay
        expect(saved.info.timing?.ttftMs).toBeGreaterThanOrEqual(120)
        if (saved.info.timing?.decodeMs !== undefined) {
          expect(saved.info.timing.decodeMs).toBeGreaterThan(0)
        }
        const stepFinish = saved.parts.find((p): p is MessageV2.StepFinishPart => p.type === "step-finish")
        expect(stepFinish?.timing).toEqual(saved.info.timing)
      }),
    { config: (url) => providerCfg(url) },
  ),
)

it.live("omits zero ttftMs and decodeMs as unavailable when persisting step timing", () =>
  provideTmpdirServer(
    ({ dir }) =>
      Effect.gen(function* () {
        const { chat, message, handle } = yield* setupTurn(dir, "zero timing")
        yield* handle.replay({
          text: "instant",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          tools: {},
          messages: [],
          timing: {
            requestStartedAt: 1000,
            firstTokenAt: 1000,
            streamFinishedAt: 1000,
          },
        })

        const saved = MessageV2.get({ sessionID: chat.id, messageID: message.id })
        if (saved.info.role !== "assistant") throw new Error("expected assistant")
        expect(saved.info.timing).toBeUndefined()
        const stepFinish = saved.parts.find((p): p is MessageV2.StepFinishPart => p.type === "step-finish")
        expect(stepFinish?.timing).toBeUndefined()
      }),
    { config: (url) => providerCfg(url) },
  ),
)
