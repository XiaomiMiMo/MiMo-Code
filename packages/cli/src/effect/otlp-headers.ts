export function parseOtlpHeaders(value: string): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const rawEntry of value.split(",")) {
    const entry = rawEntry.trim()
    if (!entry) continue
    const eqIndex = entry.indexOf("=")
    if (eqIndex < 1) continue
    const key = entry.slice(0, eqIndex).trim()
    if (!key || /\s/.test(key)) continue
    headers[key] = entry.slice(eqIndex + 1).trim()
  }
  return headers
}
