import { describe, expect, test } from "bun:test"
import type { AssistantMessage, Message, UserMessage } from "@mimo-ai/sdk/v2"
import {
  formatSessionSpeed,
  formatTPS,
  formatTTFT,
  sessionSpeedStats,
} from "../../../src/cli/cmd/tui/feature-plugins/sidebar/tps"

function assistantMsg(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    id: "msg_a",
    sessionID: "ses_1",
    role: "assistant",
    parentID: "msg_u",
    modelID: "test-model",
    providerID: "test",
    mode: "build",
    agent: "build",
    path: { cwd: "/tmp/example", root: "/tmp/example" },
    cost: 0,
    tokens: {
      input: 100,
      output: 100,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    time: { created: 1000, completed: 5000 },
    timing: { ttftMs: 500, decodeMs: 2000 },
    ...overrides,
  }
}

function userMsg(id = "msg_u"): UserMessage {
  return {
    id,
    sessionID: "ses_1",
    role: "user",
    time: { created: 1000 },
    agent: "build",
    model: { providerID: "test", modelID: "test-model" },
  }
}

describe("sessionSpeedStats", () => {
  test("returns empty stats when no completed timed assistant messages exist", () => {
    expect(sessionSpeedStats([])).toEqual({
      ttftMs: 0,
      ttftSteps: 0,
      decodeMs: 0,
      decodeTokens: 0,
      avgTtftMs: null,
      tps: null,
    })

    expect(sessionSpeedStats([userMsg()])).toEqual({
      ttftMs: 0,
      ttftSteps: 0,
      decodeMs: 0,
      decodeTokens: 0,
      avgTtftMs: null,
      tps: null,
    })
  })

  test("aggregates whole-conversation TPS and avg TTFT across multiple completed steps", () => {
    const messages: Message[] = [
      userMsg("u1"),
      // Step 1: 100 output + 50 reasoning = 150 tokens, decode 1000ms, ttft 400ms
      assistantMsg({
        id: "a1",
        tokens: { input: 200, output: 100, reasoning: 50, cache: { read: 0, write: 0 } },
        time: { created: 1000, completed: 60_000 }, // long tool wait must not affect TPS
        timing: { ttftMs: 400, decodeMs: 1000 },
      }),
      // Step 2: 250 output + 0 reasoning = 250 tokens, decode 4000ms, ttft 1200ms
      assistantMsg({
        id: "a2",
        tokens: { input: 500, output: 250, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 60_000, completed: 70_000 },
        timing: { ttftMs: 1200, decodeMs: 4000 },
      }),
    ]

    const stats = sessionSpeedStats(messages)
    // Total decode: 400 tokens / 5s = 80 t/s; Avg TTFT: (400 + 1200) / 2 = 800ms
    expect(stats).toEqual({
      ttftMs: 1600,
      ttftSteps: 2,
      decodeMs: 5000,
      decodeTokens: 400,
      avgTtftMs: 800,
      tps: 80,
    })
  })

  test("handles reasoning-only completed step (output == 0, reasoning > 0)", () => {
    const stats = sessionSpeedStats([
      assistantMsg({
        tokens: { input: 50, output: 0, reasoning: 60, cache: { read: 0, write: 0 } },
        timing: { ttftMs: 300, decodeMs: 2000 },
      }),
    ])
    expect(stats.tps).toBe(30)
    expect(stats.avgTtftMs).toBe(300)
  })

  test("records TTFT without distorting decode when output + reasoning is 0", () => {
    const stats = sessionSpeedStats([
      assistantMsg({
        id: "a1",
        tokens: { input: 50, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        timing: { ttftMs: 600, decodeMs: 500 },
      }),
    ])
    expect(stats.avgTtftMs).toBe(600)
    expect(stats.decodeMs).toBe(0)
    expect(stats.decodeTokens).toBe(0)
    expect(stats.tps).toBeNull()
  })

  test("excludes in-flight, errored, and legacy untimed messages without falling back to completed - created", () => {
    const messages: Message[] = [
      // Completed timed step
      assistantMsg({
        id: "a_valid",
        tokens: { input: 100, output: 80, reasoning: 20, cache: { read: 0, write: 0 } },
        timing: { ttftMs: 500, decodeMs: 2000 },
      }),
      // Legacy message without timing
      assistantMsg({
        id: "a_legacy",
        tokens: { input: 100, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
        timing: undefined,
      }),
      // In-flight streaming message (no time.completed)
      assistantMsg({
        id: "a_streaming",
        time: { created: 10_000 },
        tokens: { input: 100, output: 999, reasoning: 0, cache: { read: 0, write: 0 } },
        timing: { ttftMs: 9000, decodeMs: 9000 },
      }),
      // Errored message
      assistantMsg({
        id: "a_error",
        error: { name: "UnknownError", data: { message: "boom" } },
        timing: { ttftMs: 9000, decodeMs: 9000 },
      }),
    ]

    const stats = sessionSpeedStats(messages)
    expect(stats).toEqual({
      ttftMs: 500,
      ttftSteps: 1,
      decodeMs: 2000,
      decodeTokens: 100,
      avgTtftMs: 500,
      tps: 50,
    })
  })

  test("treats zero or missing ttftMs and decodeMs as unavailable without distorting other steps", () => {
    const singleZero = sessionSpeedStats([
      assistantMsg({
        tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        timing: { ttftMs: 0, decodeMs: 0 },
      }),
    ])
    expect(singleZero).toEqual({
      ttftMs: 0,
      ttftSteps: 0,
      decodeMs: 0,
      decodeTokens: 0,
      avgTtftMs: null,
      tps: null,
    })

    // Zero decodeMs/ttftMs on a second step must not inflate TPS or dilute avg TTFT of step 1
    const mixed = sessionSpeedStats([
      assistantMsg({
        id: "a1",
        tokens: { input: 100, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        timing: { ttftMs: 800, decodeMs: 2000 },
      }),
      assistantMsg({
        id: "a2",
        tokens: { input: 100, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
        timing: { ttftMs: 0, decodeMs: 0 },
      }),
    ])
    expect(mixed).toEqual({
      ttftMs: 800,
      ttftSteps: 1,
      decodeMs: 2000,
      decodeTokens: 100,
      avgTtftMs: 800,
      tps: 50,
    })
  })
})

describe("formatTPS", () => {
  test("returns null for null, zero, negative, or non-finite values", () => {
    expect(formatTPS(null)).toBeNull()
    expect(formatTPS(0)).toBeNull()
    expect(formatTPS(-5)).toBeNull()
    expect(formatTPS(Number.NaN)).toBeNull()
    expect(formatTPS(Number.POSITIVE_INFINITY)).toBeNull()
  })

  test("renders <1 t/s when 0 < tps < 1", () => {
    expect(formatTPS(0.4)).toBe("<1 t/s")
  })

  test("rounds positive values to integer", () => {
    expect(formatTPS(42.6)).toBe("43 t/s")
    expect(formatTPS(42.4)).toBe("42 t/s")
    expect(formatTPS(1)).toBe("1 t/s")
  })
})

describe("formatTTFT", () => {
  test("returns null for null, zero, negative, or non-finite values", () => {
    expect(formatTTFT(null)).toBeNull()
    expect(formatTTFT(0)).toBeNull()
    expect(formatTTFT(-1)).toBeNull()
    expect(formatTTFT(Number.NaN)).toBeNull()
  })

  test("formats sub-100ms in milliseconds", () => {
    expect(formatTTFT(1)).toBe("1ms TTFT")
    expect(formatTTFT(42.4)).toBe("42ms TTFT")
    expect(formatTTFT(99)).toBe("99ms TTFT")
  })

  test("formats 100ms to <60s in tenths of a second", () => {
    expect(formatTTFT(100)).toBe("0.1s TTFT")
    expect(formatTTFT(840)).toBe("0.8s TTFT")
    expect(formatTTFT(12_340)).toBe("12.3s TTFT")
  })

  test("formats >=60s in minutes and seconds", () => {
    expect(formatTTFT(60_000)).toBe("1m0s TTFT")
    expect(formatTTFT(125_400)).toBe("2m5s TTFT")
  })
})

describe("formatSessionSpeed", () => {
  test("combines TPS and avg TTFT with middle dot", () => {
    expect(
      formatSessionSpeed({
        ttftMs: 800,
        ttftSteps: 1,
        decodeMs: 2000,
        decodeTokens: 84,
        avgTtftMs: 800,
        tps: 42,
      }),
    ).toBe("42 t/s · 0.8s TTFT")
  })

  test("renders available metric alone when the other is null", () => {
    expect(
      formatSessionSpeed({
        ttftMs: 800,
        ttftSteps: 1,
        decodeMs: 0,
        decodeTokens: 0,
        avgTtftMs: 800,
        tps: null,
      }),
    ).toBe("0.8s TTFT")

    expect(
      formatSessionSpeed({
        ttftMs: 0,
        ttftSteps: 0,
        decodeMs: 2000,
        decodeTokens: 84,
        avgTtftMs: null,
        tps: 42,
      }),
    ).toBe("42 t/s")
  })

  test("returns null when both metrics are unavailable", () => {
    expect(
      formatSessionSpeed({
        ttftMs: 0,
        ttftSteps: 0,
        decodeMs: 0,
        decodeTokens: 0,
        avgTtftMs: null,
        tps: null,
      }),
    ).toBeNull()
  })
})
