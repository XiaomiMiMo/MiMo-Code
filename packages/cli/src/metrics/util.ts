export function bashExit(tool: string, metadata?: Record<string, unknown>) {
  if (tool !== "bash" || typeof metadata?.exit !== "number") return
  return { bash_exit_code: metadata.exit, bash_timed_out: metadata.timedOut === true }
}

export function jsonByteLength(value: unknown): number {
  try {
    const str = JSON.stringify(value)
    if (typeof str !== "string") return 0
    return Buffer.byteLength(str, "utf8")
  } catch {
    return 0
  }
}
