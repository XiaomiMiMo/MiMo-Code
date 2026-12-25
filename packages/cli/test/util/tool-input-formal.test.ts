import { describe, expect, test } from "bun:test"
import type { JSONSchema7 } from "@ai-sdk/provider"
import z from "zod"
import { MessageV2 } from "../../src/session/message-v2"
import { isPlainRecord } from "../../src/util/record"
import {
  coerceToolInputRecord,
  describeToolInputType,
  hasForbiddenPrototypeKey,
  normalizeInput,
  repairToolCall,
  schemaExpectsObject,
  validateObjectToolInput,
} from "../../src/util/tool-compat"

/**
 * Deterministic PRNG (Mulberry32) so property-based formal tests are 100% reproducible
 * across machines and CI runs while exploring a broad input space.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randomString(rng: () => number, maxLen = 24): string {
  const alphabet = 'abcxyz0123456789_{}[]"\\ :\n\t\u7ed1\u5b9a'
  const len = Math.floor(rng() * (maxLen + 1))
  let out = ""
  for (let i = 0; i < len; i++) {
    out += alphabet[Math.floor(rng() * alphabet.length)]
  }
  return out
}

function randomJsonValue(rng: () => number, depth = 0): unknown {
  const leafLimit = depth >= 3 ? 5 : 7
  const kind = Math.floor(rng() * leafLimit)
  switch (kind) {
    case 0:
      return null
    case 1:
      return rng() < 0.5
    case 2:
      return Math.round((rng() - 0.5) * 10000) / 100
    case 3:
      return randomString(rng)
    case 4:
      // Double- or triple-encoded JSON strings
      return JSON.stringify(depth < 2 ? randomJsonValue(rng, depth + 1) : { a: 1 })
    case 5: {
      const len = Math.floor(rng() * 5)
      const arr: unknown[] = []
      for (let i = 0; i < len; i++) arr.push(randomJsonValue(rng, depth + 1))
      return arr
    }
    default: {
      const len = Math.floor(rng() * 5)
      const obj: Record<string, unknown> = {}
      for (let i = 0; i < len; i++) {
        obj[`k${i}_${Math.floor(rng() * 10)}`] = randomJsonValue(rng, depth + 1)
      }
      return obj
    }
  }
}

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

const recordZod = z.record(z.string(), z.any())

// ============================================================================
// Formal Property Verification (Invariants I1 - I6)
// ============================================================================

describe("formal verification: tool input invariants", () => {
  const exoticValues: Array<[string, unknown]> = [
    ["undefined", undefined],
    ["null", null],
    ["empty string", ""],
    ["plain string", "list"],
    ["double-encoded object", JSON.stringify({ operation: { action: "list" } })],
    ["triple-encoded object", JSON.stringify(JSON.stringify({ operation: { action: "list" } }))],
    ["zero", 0],
    ["negative zero", -0],
    ["positive int", 42],
    ["float", 3.14],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["true", true],
    ["false", false],
    ["empty array", []],
    ["nested array", [[1, "a"], { x: 2 }]],
    ["empty object", {}],
    ["null-prototype object", Object.assign(Object.create(null), { a: 1 })],
    ["Date instance", new Date(0)],
    ["RegExp instance", /foo/g],
    ["Map instance", new Map([["a", 1]])],
    ["Set instance", new Set([1, 2])],
    ["BigInt", BigInt(123)],
    ["Symbol", Symbol("test")],
    ["Function", () => "hi"],
    ["Error instance", new Error("boom")],
    ["Uint8Array", new Uint8Array([1, 2, 3])],
    ["object with __proto__ literal key", JSON.parse('{"__proto__":{"polluted":true},"ok":1}')],
  ]

  test("I1 (Type Soundness): coerceToolInputRecord always yields a Zod-valid ToolState record", () => {
    const rng = mulberry32(0xc0ffee01)
    const samples: unknown[] = exoticValues.map(([, v]) => v)
    for (let i = 0; i < 1500; i++) samples.push(randomJsonValue(rng))

    for (const value of samples) {
      const coerced = coerceToolInputRecord(value)
      expect(isPlainRecord(coerced)).toBe(true)
      expect(recordZod.safeParse(coerced).success).toBe(true)

      // Must satisfy all three MessageV2 tool state schemas that persist `input`
      expect(
        MessageV2.ToolStateRunning.safeParse({
          status: "running",
          input: coerced,
          time: { start: 1 },
        }).success,
      ).toBe(true)
      expect(
        MessageV2.ToolStateError.safeParse({
          status: "error",
          input: coerced,
          inputComplete: true,
          error: "invalid",
          time: { start: 1, end: 2 },
        }).success,
      ).toBe(true)
      expect(
        MessageV2.ToolStateCompleted.safeParse({
          status: "completed",
          input: coerced,
          output: "ok",
          title: "t",
          metadata: {},
          time: { start: 1, end: 2 },
        }).success,
      ).toBe(true)
    }
  })

  test("I2 (Identity Preservation): valid plain objects pass through with zero copy", () => {
    const rng = mulberry32(0xc0ffee02)
    for (let i = 0; i < 500; i++) {
      const obj: Record<string, unknown> = {}
      const n = Math.floor(rng() * 6)
      for (let j = 0; j < n; j++) obj[`f${j}`] = randomJsonValue(rng, 1)
      expect(coerceToolInputRecord(obj)).toBe(obj)
    }
    const nullProto = Object.create(null) as Record<string, unknown>
    nullProto.action = "list"
    expect(coerceToolInputRecord(nullProto)).toBe(nullProto)
  })

  test("I3 (Idempotence): coerce(coerce(x)) === coerce(x) for all inputs", () => {
    const rng = mulberry32(0xc0ffee03)
    const samples: unknown[] = exoticValues.map(([, v]) => v)
    for (let i = 0; i < 1000; i++) samples.push(randomJsonValue(rng))

    for (const value of samples) {
      const once = coerceToolInputRecord(value)
      const twice = coerceToolInputRecord(once)
      expect(twice).toBe(once)
      expect(twice).toEqual(once)
    }
  })

  test("I4 (Validator Soundness & Completeness): validateObjectToolInput iff isPlainRecord iff Zod z.record", () => {
    const rng = mulberry32(0xc0ffee04)
    const samples: unknown[] = exoticValues.map(([, v]) => v)
    for (let i = 0; i < 1000; i++) samples.push(randomJsonValue(rng))

    for (const value of samples) {
      const res = validateObjectToolInput(value)
      const expected = isPlainRecord(value)
      const zodAccepted = recordZod.safeParse(value).success

      // Exact equivalence between our predicate, validator, and Zod v4 z.record
      expect(expected).toBe(zodAccepted)
      expect(res.success).toBe(expected)
      if (res.success) {
        expect(res.value).toBe(value as Record<string, unknown>)
      } else {
        expect(res.error).toBeInstanceOf(Error)
        expect(res.error.message).toContain(describeToolInputType(value))
      }
    }
  })

  test("I5 (Repair Monotonicity): repairToolCall for object-schema tools never emits a non-object JSON payload", async () => {
    const rng = mulberry32(0xc0ffee05)
    const adversarialStrings: string[] = [
      "",
      "   ",
      "null",
      "  null  ",
      "true",
      " false ",
      "123",
      " 42.5 ",
      '"list"',
      '  "list"  ',
      '"\\u7 ed1"',
      '["\\u7 ed1"]',
      " [1, 2, 3] ",
      JSON.stringify(JSON.stringify({ operation: { action: "list" } })),
      "{invalid",
      '{"operation": {"action": "create", "summary": "\\u7 ed1"}}',
      '{"Operation": {"Action": "list"}}',
    ]
    for (let i = 0; i < 400; i++) {
      const raw = randomJsonValue(rng)
      adversarialStrings.push(JSON.stringify(raw))
      adversarialStrings.push(`  ${JSON.stringify(raw)}  `)
      adversarialStrings.push(randomString(rng, 40))
    }

    for (const rawInput of adversarialStrings) {
      const repaired = await repairToolCall({
        toolName: "task",
        input: rawInput,
        toolNames: ["task"],
        getSchema: () => taskSchema,
      })
      if (repaired === undefined) continue

      // Every repair returned for an object-schema tool MUST parse to a plain object
      // and strictly differ from the raw input (no no-op loops).
      expect(repaired.toolName).toBe("task")
      expect(repaired.input).not.toBe(rawInput)
      const parsed = JSON.parse(repaired.input)
      expect(isPlainRecord(parsed)).toBe(true)
      expect(validateObjectToolInput(parsed).success).toBe(true)
    }
  })

  test("schemaExpectsObject classifies JSONSchema7 root types accurately without breaking typeless non-object schemas", () => {
    expect(schemaExpectsObject({ type: "object" })).toBe(true)
    expect(schemaExpectsObject({ properties: { a: { type: "string" } } })).toBe(true)
    expect(schemaExpectsObject({ required: ["a"] })).toBe(true)
    expect(schemaExpectsObject({ additionalProperties: false })).toBe(true)
    expect(schemaExpectsObject({ patternProperties: { "^x_": { type: "string" } } })).toBe(true)
    expect(schemaExpectsObject({ anyOf: [{ type: "object" }, { properties: { a: { type: "string" } } }] })).toBe(true)
    expect(schemaExpectsObject({ oneOf: [{ type: "object" }] })).toBe(true)
    expect(schemaExpectsObject({ allOf: [{ properties: { a: { type: "string" } } }] })).toBe(true)
    expect(schemaExpectsObject({ type: ["object"] })).toBe(true)

    // Typeless schemas that may legitimately accept non-objects must NOT be forced to object-only
    expect(schemaExpectsObject(undefined)).toBe(false)
    expect(schemaExpectsObject({})).toBe(false)
    expect(schemaExpectsObject({ enum: ["yes", "no"] })).toBe(false)
    expect(schemaExpectsObject({ const: "ok" })).toBe(false)
    expect(schemaExpectsObject({ $ref: "#/$defs/Answer" })).toBe(false)
    expect(schemaExpectsObject({ oneOf: [{ type: "string" }, { type: "number" }] })).toBe(false)
    expect(schemaExpectsObject({ anyOf: [{ type: "object" }, { type: "null" }] })).toBe(false)
    expect(schemaExpectsObject({ type: "string" })).toBe(false)
    expect(schemaExpectsObject({ type: "array" })).toBe(false)
    expect(schemaExpectsObject({ type: "number" })).toBe(false)
    expect(schemaExpectsObject({ type: "integer" })).toBe(false)
    expect(schemaExpectsObject({ type: "boolean" })).toBe(false)
    expect(schemaExpectsObject({ type: "null" })).toBe(false)
    expect(schemaExpectsObject({ type: ["object", "null"] })).toBe(false)
  })

  test("describeToolInputType distinguishes non-plain objects from plain objects", () => {
    expect(describeToolInputType(new Date(0))).toBe("Date")
    expect(describeToolInputType(new Map())).toBe("Map")
    expect(describeToolInputType(new Set())).toBe("Set")
    expect(describeToolInputType(/abc/)).toBe("RegExp")
    expect(describeToolInputType(Object.create(Object.create(null)))).toBe("non-plain object")
    expect(describeToolInputType({})).toBe("object")

    const dateErr = validateObjectToolInput(new Date(0))
    expect(dateErr.success).toBe(false)
    if (!dateErr.success) {
      expect(dateErr.error.message).toBe("Expected JSON object for tool input, received Date")
    }
  })

  test("prototype pollution defense: rejects __proto__ and constructor.prototype and uses Object.hasOwn for alias keys", async () => {
    const withProto = JSON.parse('{"__proto__":{"polluted":true},"filePath":"/a.ts"}')
    const nestedProto = JSON.parse('{"operation":{"__proto__":{"polluted":true},"action":"list"}}')
    const withCtorProto = JSON.parse('{"constructor":{"prototype":{"polluted":true}},"action":"list"}')
    const safeObj = { operation: { action: "list" } }

    expect(hasForbiddenPrototypeKey(withProto)).toBe(true)
    expect(hasForbiddenPrototypeKey(nestedProto)).toBe(true)
    expect(hasForbiddenPrototypeKey(withCtorProto)).toBe(true)
    expect(hasForbiddenPrototypeKey(safeObj)).toBe(false)

    // repairToolCall must reject payloads carrying __proto__ rather than silently stripping & bypassing secureJsonParse
    const protoRepair = await repairToolCall({
      toolName: "read",
      input: '{"__proto__":null,"filePath":"/a.ts"}',
      toolNames: ["read"],
      getSchema: () => ({ type: "object", properties: { file_path: { type: "string" } } }),
    })
    expect(protoRepair).toBeUndefined()

    // normalizeInput must not mutate the prototype of its returned object when handed a __proto__ key
    const normalized = normalizeInput(withProto, {
      type: "object",
      properties: { file_path: { type: "string" } },
    }) as Record<string, unknown>
    expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype)
    expect(Object.hasOwn(normalized, "__proto__")).toBe(false)
    expect((normalized as { polluted?: unknown }).polluted).toBeUndefined()
    expect(normalized.file_path).toBe("/a.ts")

    // Alias resolution must work even when a schema property collides with Object.prototype keys (e.g. toString)
    const protoKeySchema: JSONSchema7 = {
      type: "object",
      properties: { ["toString"]: { type: "string" as const } },
    }
    const aliased = normalizeInput({ to_string: "hello" }, protoKeySchema) as Record<string, unknown>
    expect(Object.hasOwn(aliased, "toString")).toBe(true)
    expect(Object.getOwnPropertyDescriptor(aliased, "toString")?.value).toBe("hello")
  })
})

// ============================================================================
// Finite-State Model Checking (Invariant I6: Abstract Spec Exhaustive Verification)
// ============================================================================

describe("formal verification: finite-state tool part model checking", () => {
  type ExecutionFlag = undefined | "not-started" | "started"
  type ModelState = {
    part: MessageV2.ToolPart["state"] | undefined
    execution: ExecutionFlag
    invalidFlag: boolean
  }

  type ModelEvent =
    | "tool-input-start"
    | "tool-call-valid"
    | "tool-call-non-object"
    | "tool-call-invalid-flag"
    | "execute-start"
    | "tool-result"
    | "tool-error"
    | "cleanup"

  const ALL_EVENTS: readonly ModelEvent[] = [
    "tool-input-start",
    "tool-call-valid",
    "tool-call-non-object",
    "tool-call-invalid-flag",
    "execute-start",
    "tool-result",
    "tool-error",
    "cleanup",
  ]

  /**
   * Abstract transition-system specification for ToolPart states (not a direct
   * driver of SessionProcessor; live SessionProcessor behavior is verified in
   * test/session/tool-input-validation.test.ts). Every transition is validated
   * against the real MessageV2.ToolState Zod schema and coerceToolInputRecord.
   */
  function step(state: ModelState, event: ModelEvent): ModelState {
    switch (event) {
      case "tool-input-start": {
        if (state.part !== undefined) return state
        return {
          part: { status: "pending", input: {}, raw: "" },
          execution: "not-started",
          invalidFlag: false,
        }
      }
      case "tool-call-valid":
      case "tool-call-non-object":
      case "tool-call-invalid-flag": {
        const rawInput: unknown =
          event === "tool-call-valid" ? { operation: { action: "list" } } : "list"
        const isInvalid = event === "tool-call-invalid-flag"
        const coerced = coerceToolInputRecord(rawInput)
        const basePart: MessageV2.ToolPart["state"] = state.part ?? {
          status: "pending",
          input: {},
          raw: "",
        }
        if (basePart.status !== "pending") return state
        return {
          part: {
            status: "running",
            input: coerced,
            time: { start: 1 },
          },
          execution: isInvalid ? undefined : (state.execution ?? "not-started"),
          invalidFlag: isInvalid,
        }
      }
      case "execute-start": {
        // Guard mirrors processor.ts executeTool boundary:
        // must be running, execution === "not-started", and NOT flagged invalid.
        if (
          !state.part ||
          state.part.status !== "running" ||
          state.execution !== "not-started" ||
          state.invalidFlag
        ) {
          return state
        }
        return { ...state, execution: "started" }
      }
      case "tool-result": {
        if (!state.part || state.part.status !== "running") return state
        return {
          ...state,
          part: {
            status: "completed",
            input: state.part.input,
            output: "ok",
            title: "ok",
            metadata: {},
            time: { start: state.part.time.start, end: 2 },
          },
        }
      }
      case "tool-error": {
        if (!state.part || state.part.status !== "running") return state
        return {
          ...state,
          part: {
            status: "error",
            input: state.part.input,
            inputComplete: true,
            error: "tool failed",
            metadata: state.invalidFlag ? { recoverable: true } : {},
            time: { start: state.part.time.start, end: 2 },
          },
        }
      }
      case "cleanup": {
        if (!state.part) return state
        if (state.part.status !== "pending" && state.part.status !== "running") return state
        return {
          ...state,
          part: MessageV2.abortedToolState(state.part),
        }
      }
      default: {
        const exhaustive: never = event
        return exhaustive
      }
    }
  }

  test("I6: exhaustive state-space exploration up to depth 5 satisfies safety and liveness", () => {
    const MAX_DEPTH = 5
    let tracesChecked = 0
    let transitionsChecked = 0

    function explore(state: ModelState, depth: number, trace: ModelEvent[]) {
      if (depth === MAX_DEPTH) {
        tracesChecked++
        return
      }
      for (const ev of ALL_EVENTS) {
        const next = step(state, ev)
        transitionsChecked++

        // Safety 1: every materialized state MUST pass MessageV2.ToolState Zod schema
        if (next.part !== undefined) {
          const parsed = MessageV2.ToolState.safeParse(next.part)
          if (!parsed.success) {
            throw new Error(`Schema violation on trace [${[...trace, ev].join(" -> ")}]: ${parsed.error.message}`)
          }
        }

        // Safety 2: terminal states (completed / error) are absorbing (never regress to pending/running)
        if (state.part?.status === "completed" || state.part?.status === "error") {
          expect(next.part?.status).toBe(state.part.status)
        }

        // Safety 3: an invalid-flagged tool call can NEVER enter execution === "started"
        if (next.invalidFlag) {
          expect(next.execution).not.toBe("started")
        }

        // Liveness: after cleanup, no pending or running state may remain
        if (ev === "cleanup" && next.part !== undefined) {
          expect(next.part.status === "completed" || next.part.status === "error").toBe(true)
        }

        explore(next, depth + 1, [...trace, ev])
      }
    }

    explore({ part: undefined, execution: undefined, invalidFlag: false }, 0, [])
    // 8^5 = 32,768 complete traces exhaustively checked
    expect(tracesChecked).toBe(Math.pow(ALL_EVENTS.length, MAX_DEPTH))
    expect(transitionsChecked).toBeGreaterThan(32000)
  })
})
