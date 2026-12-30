import assert from "node:assert/strict"
import { parseOtlpHeaders } from "../../src/effect/otlp-headers.ts"

const { describe, test } = await import("bun:test").catch(() => import("node:test"))

describe("parseOtlpHeaders", () => {
  test("trims whitespace around entries, keys, and values", () => {
    assert.deepEqual(parseOtlpHeaders("Authorization=Bearer abc, X-Tenant = prod "), {
      Authorization: "Bearer abc",
      "X-Tenant": "prod",
    })
  })

  test("skips entries without '='", () => {
    assert.deepEqual(parseOtlpHeaders("a=1,broken,c=2"), { a: "1", c: "2" })
  })

  test("skips entries with an empty or whitespace-containing key", () => {
    assert.deepEqual(parseOtlpHeaders("=x, =y,bad key=z,a=1"), { a: "1" })
  })

  test("keeps '=' inside values", () => {
    assert.deepEqual(parseOtlpHeaders("a=b=c"), { a: "b=c" })
  })

  test("returns an empty record for empty or whitespace-only input", () => {
    assert.deepEqual(parseOtlpHeaders(""), {})
    assert.deepEqual(parseOtlpHeaders(" , , "), {})
  })
})
