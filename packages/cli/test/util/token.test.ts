import { describe, expect, test } from "bun:test"
import { Token } from "../../src/util"

describe("Token.estimate", () => {
  test("returns 0 for empty string", () => {
    expect(Token.estimate("")).toBe(0)
  })

  test("estimates ASCII text at 4 UTF-8 bytes per token", () => {
    expect(Token.estimate("abcd")).toBe(1)
    expect(Token.estimate("a".repeat(4000))).toBe(1000)
  })

  test("estimates CJK text using UTF-8 bytes / 4 (3 bytes per character)", () => {
    // 4 CJK chars = 12 UTF-8 bytes -> 12 / 4 = 3 tokens
    expect(Token.estimate("你好世界")).toBe(3)
    // 100 CJK chars = 300 UTF-8 bytes -> 300 / 4 = 75 tokens
    expect(Token.estimate("中".repeat(100))).toBe(75)
  })

  test("estimates mixed ASCII, CJK, and 4-byte emoji by UTF-8 byte length", () => {
    // "hello" (5) + "世界" (6) + "!" (1) = 12 bytes -> 3 tokens
    expect(Token.estimate("hello世界!")).toBe(3)
    // 1 emoji (4 UTF-8 bytes) -> 1 token
    expect(Token.estimate("🚀")).toBe(1)
    // 4 emojis (16 UTF-8 bytes) -> 4 tokens
    expect(Token.estimate("🚀🎉🔥✨")).toBe(4)
  })
})
