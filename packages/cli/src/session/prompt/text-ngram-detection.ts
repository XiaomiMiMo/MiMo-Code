import { Flag } from "@/flag/flag"

export const TEXT_NGRAM_MAX_RECOVERY = 2

function isWhitespaceCode(code: number): boolean {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d)
  if (code < 0xa0) return false
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
}

function isCjkCode(code: number): boolean {
  if (code < 0x3000) return false
  return (
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  )
}

function scanChunkTokens(chunk: string, out: string[], keepTrailingWord: boolean, carry: string = ""): string {
  const lower = chunk.toLowerCase()
  const len = lower.length
  let wordStart = -1

  for (let i = 0; i < len; i++) {
    const code = lower.charCodeAt(i)
    if (isWhitespaceCode(code)) {
      if (wordStart !== -1) {
        const part = lower.slice(wordStart, i)
        out.push(carry ? carry + part : part)
        carry = ""
        wordStart = -1
      } else if (carry) {
        out.push(carry)
        carry = ""
      }
      continue
    }
    if (isCjkCode(code)) {
      if (wordStart !== -1) {
        const part = lower.slice(wordStart, i)
        out.push(carry ? carry + part : part)
        carry = ""
        wordStart = -1
      } else if (carry) {
        out.push(carry)
        carry = ""
      }
      out.push(lower[i]!)
      continue
    }
    if (wordStart === -1) wordStart = i
  }

  if (wordStart !== -1) {
    const tail = lower.slice(wordStart)
    const next = carry ? carry + tail : tail
    if (keepTrailingWord) return next
    out.push(next)
    return ""
  }
  if (carry) {
    if (keepTrailingWord) return carry
    out.push(carry)
  }
  return ""
}

export function tokenizeForNgram(text: string): string[] {
  const out: string[] = []
  scanChunkTokens(text, out, false)
  return out
}

export function detectRepeatedNgram(tokens: readonly string[], n: number, threshold: number): boolean {
  if (tokens.length < n || threshold < 2) return false
  const counts = new Map<string, number>()
  for (let i = 0; i <= tokens.length - n; i++) {
    const gram = tokens.slice(i, i + n).join("\0")
    const next = (counts.get(gram) ?? 0) + 1
    if (next >= threshold) return true
    counts.set(gram, next)
  }
  return false
}

export function detectConsecutiveRepeat(
  tokens: readonly string[],
  minBlockSize: number,
  threshold: number,
  minDistinct: number = 3,
): boolean {
  if (threshold < 2 || tokens.length < minBlockSize * threshold) return false
  const maxPeriod = Math.floor(tokens.length / threshold)
  for (let p = minBlockSize; p <= maxPeriod; p++) {
    let run = 0
    for (let i = 0; i <= tokens.length - p - 1; i++) {
      if (tokens[i] === tokens[i + p]) {
        run++
        if (run >= p * (threshold - 1)) {
          const blockStart = i - run + 1
          const distinct = new Set(tokens.slice(blockStart, blockStart + p)).size
          if (distinct >= minDistinct) return true
          run = 0
        }
      } else {
        run = 0
      }
    }
  }
  return false
}

export class TextNgramMonitor {
  private tokens: string[] = []
  private pending = ""

  constructor(
    private readonly n: number,
    private readonly threshold: number,
    private readonly windowTokens: number,
    private readonly minDistinct: number = 3,
  ) {}

  // First-trigger detector: callers latch/abort on `true` or call `reset()`.
  append(text: string): boolean {
    if (!text) return false
    const beforeLen = this.tokens.length
    this.pending = scanChunkTokens(text, this.tokens, true, this.pending)
    const addedFinalized = this.tokens.length - beforeLen
    const hasPending = this.pending.length > 0

    if (this.tokens.length > this.windowTokens * 2) {
      this.tokens = this.tokens.slice(-this.windowTokens)
    }

    const totalLen = this.tokens.length + (hasPending ? 1 : 0)
    const windowStart = Math.max(0, totalLen - this.windowTokens)
    const winLen = totalLen - windowStart
    if (this.threshold < 2 || winLen < this.n * this.threshold) return false

    const touchedTail = addedFinalized + (hasPending ? 1 : 0)
    if (touchedTail <= 0) return false

    // Only endings within the newly appended/modified tail can form a first-time repeat.
    const checkFrom = Math.max(windowStart, totalLen - touchedTail)
    const maxPeriod = Math.floor(winLen / this.threshold)
    const tokens = this.tokens
    const tokensLen = tokens.length
    const pending = this.pending
    const at = (idx: number): string => (idx < tokensLen ? tokens[idx]! : pending)

    for (let end = checkFrom; end < totalLen; end++) {
      const avail = end - windowStart + 1
      const localMaxPeriod = Math.min(maxPeriod, Math.floor(avail / this.threshold))
      for (let p = this.n; p <= localMaxPeriod; p++) {
        if (at(end) !== at(end - p)) continue
        const need = p * (this.threshold - 1)
        let matched = true
        for (let k = 1; k < need; k++) {
          if (at(end - k) !== at(end - k - p)) {
            matched = false
            break
          }
        }
        if (!matched) continue
        const distinct = new Set<string>()
        for (let j = end - p + 1; j <= end; j++) {
          distinct.add(at(j))
          if (distinct.size >= this.minDistinct) return true
        }
      }
    }
    return false
  }

  reset() {
    this.tokens = []
    this.pending = ""
  }
}

export function createTextNgramMonitor() {
  return new TextNgramMonitor(
    Flag.MIMOCODE_TEXT_NGRAM_N,
    Flag.MIMOCODE_TEXT_REPEAT_THRESHOLD,
    Flag.MIMOCODE_TEXT_WINDOW_TOKENS,
  )
}

export function textNgramRepeat() {
  return { _tag: "TextNgramRepeat" as const }
}

export function isTextNgramRepeat(value: unknown): value is { _tag: "TextNgramRepeat" } {
  return typeof value === "object" && value !== null && "_tag" in value && value._tag === "TextNgramRepeat"
}

export const TEXT_NGRAM_RECOVERY_REMIND = `<system-reminder>
REPETITION DETECTED: Your recent output contains repeated phrases (sliding n-gram match within your last ${Flag.MIMOCODE_TEXT_WINDOW_TOKENS} tokens).

STOP repeating yourself and retry with a different approach:
- Vary your wording and reasoning — do not reuse the same phrases
- If you were about to call a tool, try a different tool or different arguments
- If you are blocked, explain what is blocking you instead of looping

Do NOT output the same phrases again.
</system-reminder>`

export const TEXT_NGRAM_RECOVERY_REPLAN = `<system-reminder>
CRITICAL REPETITION: You are STILL repeating phrases after a recovery attempt.

You MUST completely replan before continuing:
1. Abandon your current approach entirely — it is stuck in repetition
2. Write out a NEW plan with different steps and a different strategy
3. State what you were trying to do, why it failed, and how your new plan differs

Do NOT continue the same line of reasoning or reuse the same wording.
</system-reminder>`
