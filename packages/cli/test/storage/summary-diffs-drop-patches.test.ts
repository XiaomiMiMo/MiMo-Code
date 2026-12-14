import { expect, test } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { Database } from "../../src/storage"

const migration = new URL("../../migration/20261214000000_summary_diffs_drop_patches/migration.sql", import.meta.url)

const diff = (file: string, patch: string) => ({ file, patch, additions: 1, deletions: 1, status: "modified" })

// Older engines stored full-context patches in summary.diffs; the migration keeps the stats and
// drops the patch text, leaving every other field and every other row untouched.
test("migration clears summary.diffs patch text and keeps the stats", async () => {
  const sql = await Bun.file(migration).text()
  const db = new Sqlite(":memory:")
  try {
    db.exec("CREATE TABLE message (id text PRIMARY KEY, data text NOT NULL)")
    db.exec("CREATE TABLE session (id text PRIMARY KEY, summary_diffs text)")
    const user = { role: "user", summary: { title: "kept", diffs: [diff("a.ts", "--- a.ts\n+++ a.ts\n"), diff("b.ts", "")] } }
    const assistant = { role: "assistant", text: '"diffs" mentioned in text' }
    db.prepare("INSERT INTO message VALUES (?, ?)").run("msg_user", JSON.stringify(user))
    db.prepare("INSERT INTO message VALUES (?, ?)").run("msg_assistant", JSON.stringify(assistant))
    db.prepare("INSERT INTO session VALUES (?, ?)").run("ses_patched", JSON.stringify([diff("a.ts", "--- a.ts\n")]))
    db.prepare("INSERT INTO session VALUES (?, ?)").run("ses_empty", null)
    // Malformed rows and non-object array entries must not abort the migration (and with it engine startup).
    const broken = '{"summary":{"diffs":[{"patch":"x"'
    const mixedDiffs = ["note", 42, true, false, null, [1, "x"], { file: "no-patch.ts" }, diff("c.ts", "--- c\n")]
    const stringsOnly = { role: "user", summary: { diffs: ["not-an-object"] } }
    db.prepare("INSERT INTO message VALUES (?, ?)").run("msg_broken", broken)
    db.prepare("INSERT INTO message VALUES (?, ?)").run("msg_mixed", JSON.stringify({ role: "user", summary: { diffs: mixedDiffs } }))
    db.prepare("INSERT INTO message VALUES (?, ?)").run("msg_strings", JSON.stringify(stringsOnly))
    db.prepare("INSERT INTO session VALUES (?, ?)").run("ses_broken", "[{")
    db.prepare("INSERT INTO session VALUES (?, ?)").run("ses_mixed", JSON.stringify(mixedDiffs))

    db.transaction(() => {
      for (const statement of sql.split("--> statement-breakpoint")) db.exec(statement)
    })()

    const expectedMixed = ["note", 42, true, false, null, [1, "x"], { file: "no-patch.ts" }, diff("c.ts", "")]
    const read = (id: string) =>
      JSON.parse((db.prepare("SELECT data FROM message WHERE id = ?").get(id) as { data: string }).data)
    expect(read("msg_user")).toEqual({ role: "user", summary: { title: "kept", diffs: [diff("a.ts", ""), diff("b.ts", "")] } })
    expect(
      (db.prepare("SELECT json_type(data, '$.summary.diffs') AS t FROM message WHERE id = 'msg_user'").get() as { t: string }).t,
    ).toBe("array")
    expect(read("msg_assistant")).toEqual(assistant)
    expect(read("msg_mixed")).toEqual({ role: "user", summary: { diffs: expectedMixed } })
    expect(
      (db.prepare("SELECT json_type(data, '$.summary.diffs') AS t FROM message WHERE id = 'msg_mixed'").get() as { t: string }).t,
    ).toBe("array")
    expect(read("msg_strings")).toEqual(stringsOnly)
    const session = (id: string) =>
      (db.prepare("SELECT summary_diffs FROM session WHERE id = ?").get(id) as { summary_diffs: string | null }).summary_diffs
    expect(JSON.parse(session("ses_patched")!)).toEqual([diff("a.ts", "")])
    expect(JSON.parse(session("ses_mixed")!)).toEqual(expectedMixed)
    expect(session("ses_empty")).toBeNull()
    expect((db.prepare("SELECT data FROM message WHERE id = 'msg_broken'").get() as { data: string }).data).toBe(broken)
    expect(session("ses_broken")).toBe("[{")
  } finally {
    db.close()
  }
})

// The full migration chain still applies on a fresh engine database.
test("the migrated engine database keeps the message and session tables", () => {
  const sqlite = Database.Client().$client
  expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name='message'").get()).toEqual({ name: "message" })
  expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name='session'").get()).toEqual({ name: "session" })
})
