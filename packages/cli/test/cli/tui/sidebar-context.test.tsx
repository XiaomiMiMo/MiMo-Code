/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { ContextSidebar } from "../../../src/cli/cmd/tui/feature-plugins/sidebar/context"
import { createTuiPluginApi } from "../../fixture/tui-plugin"

const baseProvider = [
  {
    id: "test",
    models: {
      gpt: {
        id: "gpt",
        providerID: "test",
        api: { id: "gpt", npm: "@ai-sdk/openai" },
        limit: { context: 922_000, input: 922_000, output: 128_000 },
      },
    },
  },
] as never

test("sidebar compares the configured context limit with the model limit", async () => {
  const api = createTuiPluginApi({
    state: {
      config: { compaction: { max_context: { "test/gpt": 300_000 } } } as never,
      provider: baseProvider,
      session: {
        messages: () =>
          [
            {
              id: "msg",
              role: "assistant",
              providerID: "test",
              modelID: "gpt",
              cost: 0,
              tokens: { input: 100_000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: 1, completed: 2 },
            },
          ] as never,
      },
    },
  })

  const app = await testRender(() => <ContextSidebar api={api} session_id="ses" />)
  await app.renderOnce()

  const frame = app.captureCharFrame()
  expect(frame).toContain("33% used")
  expect(frame).toContain("limit 300K of 922K")
  // Legacy message without `timing` must not display a bogus TPS fallback
  expect(frame).not.toContain("t/s")
  expect(frame).not.toContain("TTFT")
})

test("sidebar renders whole-conversation real TPS and avg TTFT and keeps settled metrics while streaming", async () => {
  const api = createTuiPluginApi({
    state: {
      config: {} as never,
      provider: baseProvider,
      session: {
        messages: () =>
          [
            {
              id: "msg_1",
              role: "assistant",
              providerID: "test",
              modelID: "gpt",
              cost: 0,
              tokens: { input: 1000, output: 80, reasoning: 20, cache: { read: 0, write: 0 } },
              time: { created: 1000, completed: 60_000 },
              timing: { ttftMs: 400, decodeMs: 2000 },
            },
            {
              id: "msg_2",
              role: "assistant",
              providerID: "test",
              modelID: "gpt",
              cost: 0,
              tokens: { input: 2000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: 60_000, completed: 70_000 },
              timing: { ttftMs: 1200, decodeMs: 3000 },
            },
            // In-flight streaming message with text parts — must not trigger an estimated TPS override
            {
              id: "msg_3",
              role: "assistant",
              providerID: "test",
              modelID: "gpt",
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: Date.now() - 5000 },
            },
          ] as never,
      },
      part: (id: string) =>
        (id === "msg_3"
          ? [{ id: "prt_1", type: "text", text: "a".repeat(4000) }]
          : []) as never,
    },
  })

  const app = await testRender(() => <ContextSidebar api={api} session_id="ses" />)
  await app.renderOnce()

  // Settled conversation: (100 + 100) tokens / (2s + 3s) = 40 t/s; avg TTFT = (400 + 1200) / 2 = 0.8s
  expect(app.captureCharFrame()).toContain("40 t/s · 0.8s TTFT")
})

test("sidebar omits speed row while streaming before any step has completed", async () => {
  const api = createTuiPluginApi({
    state: {
      config: {} as never,
      provider: baseProvider,
      session: {
        messages: () =>
          [
            {
              id: "msg_1",
              role: "assistant",
              providerID: "test",
              modelID: "gpt",
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: Date.now() - 5000 },
            },
          ] as never,
      },
      part: () => [{ id: "prt_1", type: "text", text: "a".repeat(4000) }] as never,
    },
  })

  const app = await testRender(() => <ContextSidebar api={api} session_id="ses" />)
  await app.renderOnce()

  const frame = app.captureCharFrame()
  expect(frame).not.toContain("t/s")
  expect(frame).not.toContain("TTFT")
})
