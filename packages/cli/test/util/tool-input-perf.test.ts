import { describe, expect, test } from "bun:test"
import type { JSONSchema7 } from "@ai-sdk/provider"
import { MessageV2 } from "../../src/session/message-v2"
import {
  coerceToolInputRecord,
  repairToolCall,
  validateObjectToolInput,
} from "../../src/util/tool-compat"

const taskSchema: JSONSchema7 = {
  type: "object",
  required: ["operation"],
  properties: {
    operation: {
      type: "object",
      properties: {
        action: { type: "string" },
        summary: { type: "string" },
        id: { type: "string" },
      },
    },
  },
}

const ENFORCE_PERF_BUDGET = process.env.MIMOCODE_RUN_PERF_BUDGET === "1"

describe("perf: tool input validation and coercion", () => {
  test("fast path: 100,000 valid object validations + coercions stay zero-copy", () => {
    const validObj = { operation: { action: "create", summary: "Build 3D storm demo" } }
    // Warm up JIT
    for (let i = 0; i < 5_000; i++) {
      validateObjectToolInput(validObj)
      coerceToolInputRecord(validObj)
    }

    const iterations = 100_000
    const start = performance.now()
    let ok = 0
    for (let i = 0; i < iterations; i++) {
      const v = validateObjectToolInput(validObj)
      if (v.success) {
        const c = coerceToolInputRecord(v.value)
        if (c === validObj) ok++
      }
    }
    const elapsedMs = performance.now() - start

    expect(ok).toBe(iterations)
    // Wall-clock budget is opt-in so shared CI runners under CPU contention do not flake.
    if (ENFORCE_PERF_BUDGET) {
      expect(elapsedMs).toBeLessThan(500)
    }
  })

  test("O(1) defense on large non-object payloads (256KB strings and double-encoded JSON)", () => {
    const hugePlain = "x".repeat(256 * 1024)
    const hugeDoubleEncoded = JSON.stringify({ operation: { action: "create", summary: hugePlain } })
    const hugeArray = Array.from({ length: 10_000 }, () => "item")

    // Warm up
    for (let i = 0; i < 200; i++) {
      validateObjectToolInput(hugePlain)
      coerceToolInputRecord(hugeDoubleEncoded)
    }

    const iterations = 10_000
    const start = performance.now()
    for (let i = 0; i < iterations; i++) {
      const r1 = validateObjectToolInput(hugePlain)
      const r2 = validateObjectToolInput(hugeDoubleEncoded)
      const r3 = validateObjectToolInput(hugeArray)
      const c1 = coerceToolInputRecord(hugePlain)
      const c2 = coerceToolInputRecord(hugeDoubleEncoded)
      const c3 = coerceToolInputRecord(hugeArray)
      if (r1.success || r2.success || r3.success) throw new Error("unexpected pass")
      if (c1.raw !== hugePlain || c2.raw !== hugeDoubleEncoded || c3.raw !== hugeArray) {
        throw new Error("unexpected coercion")
      }
    }
    const elapsedMs = performance.now() - start

    if (ENFORCE_PERF_BUDGET) {
      expect(elapsedMs).toBeLessThan(500)
    }
  })

  test("repairToolCall handles large broken payloads cleanly", async () => {
    const measure = async (sizeBytes: number) => {
      const payload = JSON.stringify({
        operation: {
          action: "create",
          summary: "a".repeat(sizeBytes) + "\\u7 ed1",
        },
      })
      // Break one unicode escape in raw JSON so repairUnicodeEscapes executes full scan
      const broken = payload.replace("\\\\u7 ed1", "\\u7 ed1")
      const runs = 3
      const start = performance.now()
      for (let i = 0; i < runs; i++) {
        const res = await repairToolCall({
          toolName: "task",
          input: broken,
          toolNames: ["task"],
          getSchema: () => taskSchema,
        })
        expect(res).toBeDefined()
      }
      return (performance.now() - start) / runs
    }

    // Warm up
    await measure(4 * 1024)

    const smallMs = await measure(16 * 1024)
    const largeMs = await measure(256 * 1024) // 16x larger

    if (ENFORCE_PERF_BUDGET) {
      expect(largeMs).toBeLessThan(250)
      expect(largeMs).toBeLessThan(Math.max(smallMs * 40, 5) + 50)
    }
  })

  test("MessageV2.ToolStateRunning.safeParse with coerced non-object input succeeds across batch", () => {
    const cases: unknown[] = ["list", ["a", "b"], null, 42, true, { operation: { action: "list" } }]
    const iterations = 10_000
    const start = performance.now()
    for (let i = 0; i < iterations; i++) {
      const raw = cases[i % cases.length]
      const parsed = MessageV2.ToolStateRunning.safeParse({
        status: "running",
        input: coerceToolInputRecord(raw),
        time: { start: 1 },
      })
      if (!parsed.success) throw new Error("unexpected parse failure")
    }
    const elapsedMs = performance.now() - start

    if (ENFORCE_PERF_BUDGET) {
      expect(elapsedMs).toBeLessThan(1000)
    }
  })
})
