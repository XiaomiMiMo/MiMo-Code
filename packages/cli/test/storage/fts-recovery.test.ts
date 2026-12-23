// [TP-SE-R5-04] FTS5 recovery at the outermost database boundary.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database as BunDatabase } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { Database, eq } from "../../src/storage"
import {
  isFtsVirtualTableCorrupt,
  recoverCorruptedFtsIndexes,
  type FtsRecoveryTarget,
} from "../../src/storage/fts-recovery"
import { HistoryFtsTable, HistoryIndexMigrationTable } from "../../src/history/fts.sql"
import { MIGRATION_VERSION } from "../../src/history/migration-batch"
import { getHistoryFtsRecovery, HistoryFtsHealStatus } from "../../src/history/recovery"
import { MemoryFtsTable } from "../../src/memory/fts.sql"
import { MessageTable, PartTable, SessionTable } from "../../src/session/session.sql"
import type { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { ProjectID } from "../../src/project/schema"
import { ProjectTable } from "../../src/project/project.sql"

function seedMemory() {
  const db = Database.Client()
  db.insert(MemoryFtsTable)
    .values({
      path: "/tmp/example.md",
      scope: "global",
      scope_id: "",
      type: "free",
      body: "original",
      body_idx: "original",
      fingerprint: "fp1",
      last_indexed_at: 1,
    })
    .run()
  db.$client.exec("INSERT INTO memory_fts_idx(memory_fts_idx) VALUES('delete-all')")
  return db
}

function updateMemory(tx: Database.TxOrDb) {
  tx.update(MemoryFtsTable)
    .set({ body: "updated", body_idx: "updated" })
    .where(eq(MemoryFtsTable.path, "/tmp/example.md"))
    .run()
}

describe("storage/fts-recovery dispatcher", () => {
  test("prefers the explicitly named target without probing other tables", () => {
    const calls: string[] = []
    const db = { run: () => calls.push("probe") }
    const targets = ["history_fts_idx", "memory_fts_idx"].map((table) => ({
      table,
      recover() {
        calls.push(table)
        return { healed: true }
      },
    }))
    const err = new Error("Failed query: select * from history_fts_idx", {
      cause: new Error('fts5: corruption found reading blob 42 from table "memory_fts_idx"'),
    })
    expect(recoverCorruptedFtsIndexes(db, err, targets)).toBe(true)
    expect(calls).toEqual(["memory_fts_idx"])
  })

  test("probes targets on generic malformed errors and only heals corrupted tables", () => {
    const sqlite = new BunDatabase(":memory:")
    try {
      sqlite.exec(`
        CREATE TABLE h_base (id INTEGER PRIMARY KEY, body TEXT);
        CREATE VIRTUAL TABLE h_idx USING fts5(body, content='h_base', content_rowid='id');
        CREATE TABLE m_base (id INTEGER PRIMARY KEY, body TEXT);
        CREATE VIRTUAL TABLE m_idx USING fts5(body, content='m_base', content_rowid='id');
        INSERT INTO h_base VALUES (1, 'alpha');
        INSERT INTO h_idx(rowid, body) VALUES (1, 'alpha');
        INSERT INTO m_base VALUES (1, 'beta');
        INSERT INTO m_idx(rowid, body) VALUES (1, 'beta');
      `)
      const db = drizzle({ client: sqlite })

      // Both healthy -> nothing healed
      const genericErr = new Error("database disk image is malformed")
      const recovered: string[] = []
      const targets: FtsRecoveryTarget<typeof db>[] = ["h_idx", "m_idx"].map((table) => ({
        table,
        recover() {
          recovered.push(table)
          return { healed: true }
        },
      }))
      expect(recoverCorruptedFtsIndexes(db, genericErr, targets)).toBe(false)
      expect(recovered).toEqual([])

      expect(recoverCorruptedFtsIndexes(db, { errcode: 267 }, targets)).toBe(false)
      expect(recoverCorruptedFtsIndexes(db, new Error('fts5: checksum mismatch for table "other_idx"'), targets)).toBe(false)
      expect(recovered).toEqual([])

      // The index and content still have one row each, but no longer agree on the text.
      sqlite.exec("UPDATE m_base SET body='gamma'")
      expect(isFtsVirtualTableCorrupt(db, "h_idx")).toBe(false)
      expect(isFtsVirtualTableCorrupt(db, "m_idx")).toBe(true)
      const wrapped = new Error("Failed query: update m_base set body=?\nparams: h_idx", { cause: genericErr })
      expect(recoverCorruptedFtsIndexes(db, wrapped, targets)).toBe(true)
      expect(recovered).toEqual(["m_idx"])
    } finally {
      sqlite.close()
    }
  })
})

describe("Database top-level FTS5 recovery", () => {
  beforeEach(() => {
    Database.close()
    Database.Client()
      .update(HistoryIndexMigrationTable)
      .set({ phase: "done" })
      .where(eq(HistoryIndexMigrationTable.version, MIGRATION_VERSION))
      .run()
  })

  afterEach(() => Database.close())

  test("Database.transaction retries a nested cascaded delete atomically and runs effects once", () => {
    const now = Date.now()
    const db = Database.Client()
    const projectID = ProjectID.make("proj_rec")
    const sessionID = SessionID.make("ses_rec")
    const messageID = MessageID.make("msg_rec")
    const partID = PartID.make("prt_rec")
    const msgInfo: MessageV2.Info = {
      id: messageID,
      sessionID,
      role: "user",
      time: { created: now },
      agent: "build",
      model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
    }
    const { id: _msgId, sessionID: _msgSid, ...messageData } = msgInfo
    const partInfo: MessageV2.Part = {
      id: partID,
      sessionID,
      messageID,
      type: "text",
      text: "to be deleted",
    }
    const { id: _partId, sessionID: _partSid, messageID: _partMid, ...partData } = partInfo
    Database.use((tx) => {
      tx.insert(ProjectTable)
        .values({ id: projectID, worktree: "/tmp", sandboxes: [], time_created: now, time_updated: now })
        .run()
      tx.insert(SessionTable)
        .values({
          id: sessionID,
          project_id: projectID,
          slug: "s",
          directory: "/tmp",
          title: "t",
          version: "1",
          time_created: now,
          time_updated: now,
        })
        .run()
      tx.insert(MessageTable)
        .values({
          id: messageID,
          session_id: sessionID,
          agent_id: "main",
          data: messageData,
          time_created: now,
          time_updated: now,
        })
        .run()
      tx.insert(PartTable)
        .values({
          id: partID,
          message_id: messageID,
          session_id: sessionID,
          data: partData,
          time_created: now,
          time_updated: now,
        })
        .run()
      tx.insert(HistoryFtsTable)
        .values({
          part_id: partID,
          session_id: sessionID,
          message_id: messageID,
          project_id: projectID,
          kind: "user",
          body: "to be deleted",
          body_idx: "to be deleted",
          tool_name: null,
          time_created: now,
        })
        .run()
    })

    // Corrupt only history_fts_idx so deleting PartTable triggers history_part_ad -> history_fts_ad failure.
    db.$client.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('delete-all')")

    let outerAttempts = 0
    let effectCalls = 0
    Database.transaction(
      () => {
        outerAttempts++
        Database.effect(() => {
          effectCalls++
        })
        // Nested Database.transaction should not heal mid-transaction; the outermost frame must roll back, heal, and retry.
        Database.transaction((inner) => {
          inner.delete(PartTable).where(eq(PartTable.id, partID)).run()
        })
      },
      { behavior: "immediate" },
    )

    expect(outerAttempts).toBe(2)
    expect(effectCalls).toBe(1)
    expect(Database.use((tx) => tx.select().from(PartTable).where(eq(PartTable.id, partID)).get())).toBeUndefined()
    expect(Database.use((tx) => tx.select().from(HistoryFtsTable).where(eq(HistoryFtsTable.part_id, partID)).get())).toBeUndefined()
    expect(() => db.$client.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('integrity-check')")).not.toThrow()
  })

  test("Database.use does not duplicate earlier writes or deferred effects when FTS5 fails", () => {
    const db = seedMemory()
    db.$client.exec("CREATE TEMP TABLE audit (n INTEGER); INSERT INTO audit VALUES (0)")
    let effects = 0
    Database.use((tx) => {
      tx.run("UPDATE audit SET n=n+1")
      Database.effect(() => effects++)
      Database.transaction(updateMemory)
    })
    expect(db.$client.prepare("SELECT n FROM audit").get()).toEqual({ n: 1 })
    expect(effects).toBe(1)
    expect(db.$client.prepare("SELECT count(*) AS n FROM memory_fts_idx WHERE memory_fts_idx MATCH 'updated'").get()).toEqual({ n: 1 })
  })

  test("same-size memory drift is repaired without consuming the healthy history cooldown", () => {
    const db = seedMemory()
    db.$client.exec("INSERT INTO memory_fts_idx(rowid, body_idx) SELECT id, 'stale' FROM memory_fts")
    const check = () => db.$client.exec("INSERT INTO memory_fts_idx(memory_fts_idx, rank) VALUES('integrity-check', 1)")
    expect(check).toThrow(/malformed|corrupt|checksum/i)
    Database.use(check)
    const countHits = db.$client.prepare("SELECT count(*) AS n FROM memory_fts_idx WHERE memory_fts_idx MATCH ?")
    expect(countHits.get("stale")).toEqual({ n: 0 })
    expect(countHits.get("original")).toEqual({ n: 1 })
    const result = getHistoryFtsRecovery(db).recover(db, new Error('fts5: checksum mismatch for table "history_fts_idx"'))
    expect(result.status).toBe(HistoryFtsHealStatus.Rebuilt)
  })

  test("a pending history migration alone does not identify the failing index", () => {
    const db = seedMemory()
    db.update(HistoryIndexMigrationTable).set({ phase: "repair" }).where(eq(HistoryIndexMigrationTable.version, MIGRATION_VERSION)).run()
    Database.use(updateMemory)
    expect(db.$client.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name IN ('history_fts_ai','history_fts_ad','history_fts_au')").get()).toEqual({ n: 3 })
    expect(db.$client.prepare("SELECT count(*) AS n FROM memory_fts_idx WHERE memory_fts_idx MATCH 'updated'").get()).toEqual({ n: 1 })
  })

  test("manual transactions own recovery even after a rollback clears the driver flag", () => {
    const db = seedMemory()
    db.$client.exec("BEGIN IMMEDIATE")
    try {
      expect(() => Database.use(updateMemory)).toThrow(/malformed|corrupt/i)
    } finally {
      if (db.$client.inTransaction) db.$client.exec("ROLLBACK")
    }

    db.$client.exec(`
      CREATE TEMP TABLE audit (n INTEGER);
      CREATE TEMP TRIGGER rollback_audit BEFORE INSERT ON audit BEGIN
        SELECT RAISE(ROLLBACK, 'SQLITE_CORRUPT_VTAB');
      END;
      BEGIN IMMEDIATE;
    `)
    let attempts = 0
    expect(() => Database.use(() => {
      attempts++
      db.$client.exec("INSERT INTO audit VALUES (1)")
    })).toThrow(/corrupt/i)
    expect(attempts).toBe(1)
    expect(db.$client.inTransaction).toBe(false)
    expect(isFtsVirtualTableCorrupt(db, "memory_fts_idx")).toBe(true)
    Database.use(updateMemory)
    expect(isFtsVirtualTableCorrupt(db, "memory_fts_idx")).toBe(false)
  })

  test("a second error escapes without another replay or any effects", () => {
    seedMemory()
    const second = new Error('fts5: checksum mismatch for table "history_fts_idx"')
    let attempts = 0
    let effects = 0
    expect(() => Database.transaction((tx) => {
      attempts++
      Database.effect(() => effects++)
      updateMemory(tx)
      throw second
    })).toThrow(second)
    expect(attempts).toBe(2)
    expect(effects).toBe(0)
    expect(Database.Client().select().from(MemoryFtsTable).get()?.body).toBe("original")
  })

  test("errors from committed effects never retry database work", () => {
    seedMemory()
    const error = new Error('fts5: checksum mismatch for table "memory_fts_idx"')
    let attempts = 0
    expect(() => Database.transaction(() => {
      attempts++
      Database.effect(() => { throw error })
    })).toThrow(error)
    expect(attempts).toBe(1)
  })
})
