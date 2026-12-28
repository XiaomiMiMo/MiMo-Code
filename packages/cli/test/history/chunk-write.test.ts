// [TP-SE-R5-04] Atomic history_fts upsert/delete and manual-transaction compatibility.
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import type { SQLQueryBindings } from "bun:sqlite"
import { Database } from "../../src/storage"
import { HistoryFtsTable } from "../../src/history/fts.sql"
import { MessageTable, PartTable, SessionTable } from "../../src/session/session.sql"
import { ProjectTable } from "../../src/project/project.sql"
import { Instance } from "../../src/project/instance"
import { chunkRowFilter, deleteHistoryRows, upsertHistoryBody } from "../../src/history/chunk-write"
import { extract } from "../../src/history/extract"
import { MAX_BYTES } from "../../src/tool/truncate"

const wipe = async () => {
  await Instance.disposeAll()
  Database.use((db) => {
    db.delete(HistoryFtsTable).run()
    db.delete(PartTable).run()
    db.delete(MessageTable).run()
    db.delete(SessionTable).run()
    db.delete(ProjectTable).run()
  })
}

beforeEach(() => wipe())
afterEach(() => wipe())

function seedProject() {
  const now = Date.now()
  Database.use((db) => {
    db.insert(ProjectTable)
      .values({ id: "p", worktree: "/tmp", sandboxes: [] as any, time_created: now, time_updated: now } as any)
      .run()
  })
}

describe("history upsert truncation 兜底", () => {
  it.each([48_001, 51_200, 980_000])("extract preview + upsert writes one row within budget for %i chars", (length) => {
    const db = Database.Client()
    const extracted = extract({ type: "text", text: "x".repeat(length) } as any, "assistant")
    expect(extracted).not.toBeNull()
    upsertHistoryBody(db, {
      part_id: "prt_single", session_id: "ses_a", message_id: "msg_1",
      project_id: "p",
        kind: extracted!.kind, tool_name: null, body: extracted!.body, body_idx: extracted!.body_idx, time_created: 1,
    })
    const rows = db.select().from(HistoryFtsTable).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.part_id).toBe("prt_single")
    expect(Buffer.byteLength(rows[0]!.body)).toBeLessThanOrEqual(MAX_BYTES)
  })

  it("indexed legacy cleanup preserves adjacent ids and literal wildcard characters", () => {
    const db = Database.Client()
    const base = "prt_under_%score"
    const keep = [base + "0", base + "$", "prt_under_Xscore#0", "prt_under_%scor#0"]
    for (const id of [base, base + "#0", base + "#12", ...keep]) {
      db.insert(HistoryFtsTable).values({
        part_id: id, session_id: "ses_a", message_id: "msg_1", project_id: "p", kind: "assistant_text",
        body: "legacy", body_idx: "legacy", time_created: 1,
      }).run()
    }
    const query = db.delete(HistoryFtsTable).where(chunkRowFilter(base)).toSQL()
    const explain = db.$client.prepare("EXPLAIN QUERY PLAN " + query.sql)
    const plan = explain.all(...query.params as SQLQueryBindings[]) as { detail: string }[]
    explain.finalize()
    expect(plan.some((row) => /SCAN history_fts/.test(row.detail))).toBe(false)
    expect(plan.some((row) => /SEARCH history_fts.*INDEX/.test(row.detail))).toBe(true)
    deleteHistoryRows(db, base + "#1")
    expect(db.select().from(HistoryFtsTable).all().map((row) => row.part_id).sort()).toEqual(keep.sort())
  })

  it("upsertHistoryBody does NOT re-truncate (extract owns preview budget, D7)", () => {
    seedProject()
    // CJK segmentation expands body; re-truncating here would drop tail content
    // that was inside the original preview cap. extract() applies preview on the
    // original text first. upsert stores what extract produced.
    const body = "x".repeat(60_000) + "END_MARKER"
    Database.use((db) => {
      upsertHistoryBody(db, {
        part_id: "prt_huge",
        session_id: "ses_a",
        message_id: "msg_1",
        project_id: "p",
        kind: "assistant_text",
        tool_name: "bash",
        body,
        time_created: 1,
      })
    })
    const rows = Database.use((db) => db.select().from(HistoryFtsTable).all())
    expect(rows.length).toBe(1)
    expect(rows[0]!.body).toContain("END_MARKER")
    expect(rows[0]!.body.length).toBe(body.length)
  })

  it("delete removes base rows after budgeted upsert", () => {
    seedProject()
    Database.use((db) => {
      upsertHistoryBody(db, {
        part_id: "prt_x",
        session_id: "ses_a",
        message_id: "msg_1",
        project_id: "p",
        kind: "assistant_text",
        tool_name: null,
        body: "short body", body_idx: "short body", time_created: 2,
      })
    })
    expect(Database.use((db) => db.select().from(HistoryFtsTable).all().length)).toBe(1)
    Database.use((db) => deleteHistoryRows(db, "prt_x"))
    expect(Database.use((db) => db.select().from(HistoryFtsTable).all().length)).toBe(0)
  })

  // [TP-SE-R5-01] 同 part 重复 upsert 替换不叠加（写路径幂等）。
  it("shrinking body replaces prior rows", () => {
    seedProject()
    Database.use((db) => {
      upsertHistoryBody(db, {
        part_id: "prt_s",
        session_id: "ses_a",
        message_id: "msg_1",
        project_id: "p",
        kind: "assistant_text",
        tool_name: null,
        body: "y".repeat(80_000),
        body_idx: "x", time_created: 1,
      })
    })
    Database.use((db) => {
      upsertHistoryBody(db, {
        part_id: "prt_s",
        session_id: "ses_a",
        message_id: "msg_1",
        project_id: "p",
        kind: "assistant_text",
        tool_name: null,
        body: "tiny",
        body_idx: "x", time_created: 2,
      })
    })
    const rows = Database.use((db) => db.select().from(HistoryFtsTable).all())
    expect(rows.length).toBe(1)
    expect(rows[0]!.body).toBe("tiny")
  })

  it("upsertHistoryBody rolls back DELETE atomically when INSERT fails", () => {
    seedProject()
    const db = Database.Client()
    upsertHistoryBody(db, {
      part_id: "prt_atomic",
      session_id: "ses_a",
      message_id: "msg_1",
      project_id: "p",
      kind: "assistant_text",
      tool_name: null,
      body: "original intact body",
      body_idx: "original intact body",
      time_created: 1,
    })
    db.$client.exec(
      "CREATE TRIGGER fail_upsert_insert BEFORE INSERT ON history_fts WHEN NEW.part_id = 'prt_atomic' BEGIN SELECT RAISE(ABORT, 'simulated insert failure'); END",
    )
    try {
      expect(() =>
        upsertHistoryBody(db, {
          part_id: "prt_atomic",
          session_id: "ses_a",
          message_id: "msg_1",
          project_id: "p",
          kind: "assistant_text",
          tool_name: null,
          body: "replacement body",
          body_idx: "replacement body",
          time_created: 2,
        }),
      ).toThrow("simulated insert failure")
      const rows = db.select().from(HistoryFtsTable).all()
      expect(rows).toHaveLength(1)
      expect(rows[0]!.body).toBe("original intact body")
    } finally {
      db.$client.exec("DROP TRIGGER IF EXISTS fail_upsert_insert")
    }
  })
})

describe("history extract + budgeted index", () => {
  it("indexes tool output within the tool-output budget", () => {
    const part = {
      type: "tool",
      id: "prt_tool",
      sessionID: "ses_a",
      messageID: "msg_1",
      tool: "bash",
      state: { status: "completed", input: { command: "ls" }, output: "line\n".repeat(20_000) },
    } as never
    const extracted = extract(part, "assistant")
    expect(extracted).not.toBeNull()
    expect(Buffer.byteLength(extracted!.body, "utf-8")).toBeLessThanOrEqual(MAX_BYTES)
    seedProject()
    Database.use((db) => {
      upsertHistoryBody(db, {
        part_id: "prt_tool",
        session_id: "ses_a",
        message_id: "msg_1",
        project_id: "p",
        kind: "assistant_text",
        tool_name: extracted!.tool_name,
        body: extracted!.body,
        body_idx: "x", time_created: Date.now(),
      })
    })
    const rows = Database.use((db) => db.select().from(HistoryFtsTable).all())
    expect(rows.length).toBe(1)
  })
})
