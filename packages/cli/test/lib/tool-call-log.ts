import { expect } from "bun:test"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import * as Log from "../../src/util/log"

export const toolCallCapture = Effect.acquireRelease(
  Effect.promise(async () => {
    await Log.init({ print: false, level: "WARN" })
    const file = Bun.file(Log.file())
    return async () => (await file.text()).split("\n").filter((line) => line.startsWith("TOOLCALL "))
  }),
  () => Effect.promise(() => Log.init({ print: false, level: "DEBUG" })),
)

// Match whole lines (including the exact, closed set of fields), not just the presence of a name.
export function expectCall(rows: string[], part: { messageID: string; callID: string }, name: string, bash?: { end: string; spawned?: boolean }) {
  const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16)
  const ref = hash(JSON.stringify([part.messageID, part.callID]))
  const fields = `name="${name}" assistantId=${hash(part.messageID)} callRef=${ref}`
  const lines = rows.filter((line) => line.includes(`callRef=${ref}`)).map((line) => line.replace(/^TOOLCALL \S+ /, ""))
  expect(lines).toEqual([
    `start ${fields}`,
    ...(bash?.spawned ? [`spawned ${fields}`] : []),
    expect.stringMatching(new RegExp(`^end ${fields} durationMs=\\d+${bash?.end ?? ""}$`)),
  ])
}
