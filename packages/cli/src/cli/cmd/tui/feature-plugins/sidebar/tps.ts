import type { Message } from "@mimo-ai/sdk/v2"

const MIN_DECODE_ELAPSED_SEC = 0.001

export interface SessionSpeedStats {
  ttftMs: number
  ttftSteps: number
  decodeMs: number
  decodeTokens: number
  avgTtftMs: number | null
  tps: number | null
}

export function sessionSpeedStats(messages: readonly Message[]): SessionSpeedStats {
  let ttftMs = 0
  let ttftSteps = 0
  let decodeMs = 0
  let decodeTokens = 0

  for (const item of messages) {
    if (item.role !== "assistant") continue
    if (item.time.completed === undefined) continue
    if (item.error !== undefined) continue
    const timing = item.timing
    if (!timing) continue

    if (typeof timing.ttftMs === "number" && Number.isFinite(timing.ttftMs) && timing.ttftMs >= 0) {
      ttftMs += timing.ttftMs
      ttftSteps += 1
    }

    const outputTokens = item.tokens.output + item.tokens.reasoning
    if (
      Number.isFinite(outputTokens) &&
      outputTokens > 0 &&
      typeof timing.decodeMs === "number" &&
      Number.isFinite(timing.decodeMs) &&
      timing.decodeMs >= 0
    ) {
      decodeMs += timing.decodeMs
      decodeTokens += outputTokens
    }
  }

  const avgTtftMs = ttftSteps > 0 ? ttftMs / ttftSteps : null
  const decodeSec = decodeMs / 1000
  const tps = decodeTokens > 0 && decodeSec >= MIN_DECODE_ELAPSED_SEC ? decodeTokens / decodeSec : null

  return {
    ttftMs,
    ttftSteps,
    decodeMs,
    decodeTokens,
    avgTtftMs,
    tps,
  }
}

export function formatTPS(tps: number | null): string | null {
  if (tps === null || !Number.isFinite(tps) || tps <= 0) return null
  if (tps < 1) return "<1 t/s"
  return `${Math.round(tps)} t/s`
}

export function formatTTFT(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 100) return `${Math.round(ms)}ms TTFT`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s TTFT`
  const wholeSec = Math.round(ms / 1000)
  return `${Math.floor(wholeSec / 60)}m${wholeSec % 60}s TTFT`
}

export function formatSessionSpeed(stats: SessionSpeedStats): string | null {
  const parts = [formatTPS(stats.tps), formatTTFT(stats.avgTtftMs)].filter((part): part is string => part !== null)
  return parts.length > 0 ? parts.join(" · ") : null
}
