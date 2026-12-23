// [TP-SE-R5-04] FTS5 recovery at the outermost database boundary.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { Database as BunDatabase } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { join } from "node:path"
import { tmpdir } from "../fixture/fixture"
import { finalizeHistoryIndex } from "../fixture/history"
import { collectErrorMessage } from "../../src/storage/sqlite-tx"
import { Database, eq } from "../../src/storage"
import {
  FtsProbe,
  checkFtsIntegrity,
  recoverCorruptedFtsIndexes,
  type FtsRecoveryTarget,
} from "../../src/storage/fts-recovery"
import { HistoryFtsTable, HistoryIndexMigrationTable } from "../../src/history/fts.sql"
import { DROP_FTS_TRIGGERS, MIGRATION_VERSION } from "../../src/history/migration-batch"
import { getHistoryFtsRecovery, HistoryFtsHealStatus } from "../../src/history/recovery"
import { MemoryFtsTable } from "../../src/memory/fts.sql"
import { getMemoryFtsRecovery, MemoryFtsHealStatus } from "../../src/memory/recovery"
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
      probe: () => checkFtsIntegrity(db, table),
      recover() {
        calls.push(table)
        return { healed: true }
      },
    }))
    for (const prefix of ["", "SQLiteError: ", "SQLITE_CORRUPT: ", "SQLITE_CORRUPT_VTAB: ", "SQLiteError: SQLITE_CORRUPT_VTAB: ", "SQLiteError: SQLITE_CORRUPT: "]) {
      const err = new Error("Failed query: select * from history_fts_idx", {
        cause: new Error(`${prefix}fts5: corruption found reading blob 42 from table "memory_fts_idx"`),
      })
      expect(recoverCorruptedFtsIndexes(db, err, targets)).toBe(true)
      expect(calls.splice(0)).toEqual(["memory_fts_idx"])
    }
  })

  test("a failed sibling probe cannot establish which virtual table failed", () => {
    const error = new Error("SQLiteError: SQLITE_CORRUPT_VTAB: database disk image is malformed")
    error.cause = error
    const calls: string[] = []
    const targets = [
      { table: "large", probe: () => FtsProbe.DeferredCandidate },
      { table: "busy", probe: () => { throw new Error("database is locked") } },
    ].map((target) => ({
      ...target,
      recover() {
        calls.push(target.table)
        return { healed: true }
      },
    }))
    expect(recoverCorruptedFtsIndexes({}, error, targets)).toBe(false)
    expect(calls).toEqual([])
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
        probe: () => checkFtsIntegrity(db, table),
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
      expect(checkFtsIntegrity(db, "h_idx")).toBe(FtsProbe.Healthy)
      expect(checkFtsIntegrity(db, "m_idx")).toBe(FtsProbe.Corrupt)
      const wrapped = new Error("Failed query: update m_base set body=?\nparams: h_idx", {
        cause: new Error(`SQLiteError: SQLITE_CORRUPT: ${genericErr.message}`),
      })
      expect(recoverCorruptedFtsIndexes(db, wrapped, targets)).toBe(true)
      expect(recovered).toEqual(["m_idx"])
    } finally {
      sqlite.close()
    }
  })
})

describe("Database.use lock ownership", () => {
  for (const mode of ["autocommit", "immediate", "exclusive"] as const) {
    test(`Database.use preserves ${mode} semantics with a concurrent WAL writer`, async () => {
      await using tmp = await tmpdir()
      const file = join(tmp.path, "shared.db")
      // Bun caches BEGIN statements. Attach the WAL database before the first transaction prepares them.
      Database.close()
      const client = Database.Client().$client
      const peer = new BunDatabase(file, { create: true })
      try {
        peer.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0; CREATE TABLE audit(n INTEGER); INSERT INTO audit VALUES (0)")
        client.prepare("ATTACH DATABASE ? AS shared").run(file)
        Database.use((db) => {
          if (mode === "autocommit") {
            expect(db.get<{ n: number }>("SELECT n FROM shared.audit")?.n).toBe(0)
            peer.exec("UPDATE audit SET n=n+1")
            db.run("UPDATE shared.audit SET n=n+1")
            return
          }
          Database.transaction((tx) => {
            expect(() => peer.exec("UPDATE audit SET n=n+1")).toThrow(/locked|busy/i)
            tx.run("UPDATE shared.audit SET n=n+1")
          }, { behavior: mode })
        })
        expect(peer.prepare("SELECT n FROM audit").get()).toEqual({ n: mode === "autocommit" ? 2 : 1 })
      } finally {
        peer.close()
        Database.close()
      }
    })
  }
})

describe("Database top-level FTS5 recovery", () => {
  beforeEach(() => {
    Database.close()
    finalizeHistoryIndex()
  })

  afterEach(() => {
    if (Database.Client.isLoaded()) finalizeHistoryIndex()
    Database.close()
  })

  function migrationPhase() {
    return Database.Client().select().from(HistoryIndexMigrationTable)
      .where(eq(HistoryIndexMigrationTable.version, MIGRATION_VERSION)).get()?.phase
  }

  function triggerCount() {
    return Database.Client().get<{ n: number }>(
      "SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name IN ('history_fts_ai','history_fts_ad','history_fts_au')",
    )?.n
  }

  function seedHistoryPart() {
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
    Database.transaction((tx) => {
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

    return { db, partID }
  }

  test("Database.transaction retries a nested cascaded delete atomically and runs effects once", () => {
    const { db, partID } = seedHistoryPart()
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

  test("anonymous cascaded delete schedules large history finalize even if memory cannot be probed", async () => {
    const { db, partID } = seedHistoryPart()
    db.$client.exec(`INSERT INTO history_fts(part_id, session_id, message_id, project_id, kind, body, body_idx, time_created)
      VALUES ('kept', 'session', 'message', 'project', 'user', 'survivor', 'survivor', 2)`)
    getHistoryFtsRecovery(db, { syncRebuildRowLimit: 0 })
    seedMemory()
    getMemoryFtsRecovery(db, { syncRebuildRowLimit: 0 })
    db.$client.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('delete-all')")
    let attempts = 0
    let effects = 0
    let diagnostic = ""
    const probe = spyOn(db, "run")
    try {
      Database.transaction((tx) => {
        attempts++
        Database.effect(() => effects++)
        try {
          tx.delete(PartTable).where(eq(PartTable.id, partID)).run()
        } catch (error) {
          diagnostic = collectErrorMessage(error)
          throw error
        }
      }, { behavior: "immediate" })
      expect(probe).not.toHaveBeenCalled()
    } finally {
      probe.mockRestore()
    }
    expect(diagnostic).toMatch(/malformed|corrupt/i)
    expect(diagnostic).not.toContain("history_fts_idx")
    expect(attempts).toBe(2)
    expect(effects).toBe(1)
    expect(db.select().from(PartTable).where(eq(PartTable.id, partID)).get()).toBeUndefined()
    expect(db.select().from(HistoryFtsTable).where(eq(HistoryFtsTable.part_id, partID)).get()).toBeUndefined()
    expect(migrationPhase()).toBe("finalize")
    expect(triggerCount()).toBe(0)
    const deadline = performance.now() + 4_000
    while (migrationPhase() !== "done" && performance.now() < deadline) await Bun.sleep(50)
    expect(migrationPhase()).toBe("done")
    expect(triggerCount()).toBe(3)
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM history_fts_idx WHERE history_fts_idx MATCH 'survivor'")?.n).toBe(1)
  })

  test("equal-size large drift needs a VTAB signal and a verified healthy sibling", () => {
    const { db } = seedHistoryPart()
    getHistoryFtsRecovery(db, { syncRebuildRowLimit: 0 })
    db.$client.exec(`INSERT INTO history_fts_idx(history_fts_idx) VALUES('delete-all');
      INSERT INTO history_fts_idx(rowid, body_idx) SELECT rowid, 'stale' FROM history_fts`)
    expect(checkFtsIntegrity(db, "history_fts_idx")).toBe(FtsProbe.Corrupt)
    const generic = new Error("database disk image is malformed")
    expect(() => Database.transaction(() => { throw generic })).toThrow(generic)
    expect(migrationPhase()).toBe("done")
    let attempts = 0
    Database.transaction(() => {
      if (++attempts === 1) throw Object.assign(new Error(generic.message), { errcode: 267 })
    })
    expect(attempts).toBe(2)
    expect(migrationPhase()).toBe("finalize")
  })

  test("pending repair with stale active triggers bypasses cooldown without overwriting its phase", () => {
    const { db, partID } = seedHistoryPart()
    const history = getHistoryFtsRecovery(db)
    expect(history.recover(db, new Error('fts5: checksum mismatch for table "history_fts_idx"')).healed).toBe(true)
    getHistoryFtsRecovery(db, { syncRebuildRowLimit: 0 })
    db.update(HistoryIndexMigrationTable).set({ phase: "repair" }).where(eq(HistoryIndexMigrationTable.version, MIGRATION_VERSION)).run()
    db.$client.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('delete-all')")
    expect(triggerCount()).toBe(3)
    Database.transaction((tx) => tx.delete(PartTable).where(eq(PartTable.id, partID)).run())
    expect(migrationPhase()).toBe("repair")
    expect(triggerCount()).toBe(0)
    expect(db.select().from(PartTable).where(eq(PartTable.id, partID)).get()).toBeUndefined()
  })

  test("Database.use never replays a committed prefix on an unwrapped second write", () => {
    const db = seedMemory()
    db.$client.exec("CREATE TEMP TABLE audit (n INTEGER); INSERT INTO audit VALUES (0)")
    let attempts = 0
    expect(() => Database.use((tx) => {
      attempts++
      tx.run("UPDATE audit SET n=n+1")
      updateMemory(tx)
    })).toThrow(/malformed|corrupt/i)
    expect(attempts).toBe(1)
    expect(db.$client.prepare("SELECT n FROM audit").get()).toEqual({ n: 1 })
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
    expect(triggerCount()).toBe(3)
    expect(db.$client.prepare("SELECT count(*) AS n FROM memory_fts_idx WHERE memory_fts_idx MATCH 'updated'").get()).toEqual({ n: 1 })
  })

  test("triggerless migration drift and oversized memory never probe or replay unrelated failures", () => {
    const db = seedMemory()
    db.update(HistoryIndexMigrationTable)
      .set({ phase: "repair" })
      .where(eq(HistoryIndexMigrationTable.version, MIGRATION_VERSION))
      .run()
    db.$client.exec(DROP_FTS_TRIGGERS.join(";"))
    db.$client.exec(`INSERT INTO history_fts(part_id, session_id, message_id, project_id, kind, body, body_idx, time_created)
      VALUES ('part', 'session', 'message', 'project', 'user', 'pending', 'pending', 1)`)
    expect(checkFtsIntegrity(db, "history_fts_idx")).toBe(FtsProbe.Corrupt)
    getMemoryFtsRecovery(db, { syncRebuildRowLimit: 0 })
    const probe = spyOn(db, "run")
    try {
      let writes = 0
      expect(() => Database.use((tx) => {
        writes++
        updateMemory(tx)
      })).toThrow(/malformed|corrupt/i)
      expect(writes).toBe(1)
      for (const text of ["database disk image is malformed", 'fts5: checksum mismatch for table "history_fts_idx"']) {
        let attempts = 0
        const error = new Error(text)
        expect(() => Database.transaction(() => {
          attempts++
          throw error
        })).toThrow(error)
        expect(attempts).toBe(1)
      }
      expect(probe).not.toHaveBeenCalled()
    } finally {
      probe.mockRestore()
    }
  })

  test("a shared test database marked done with missing triggers is made searchable before new writes", () => {
    const db = Database.Client()
    db.$client.exec(DROP_FTS_TRIGGERS.join(";"))
    expect(migrationPhase()).toBe("done")
    expect(triggerCount()).toBe(0)
    finalizeHistoryIndex(db)
    expect(triggerCount()).toBe(3)
    seedHistoryPart()
    expect(db.get<{ n: number }>("SELECT count(*) AS n FROM history_fts_idx WHERE history_fts_idx MATCH 'deleted'")?.n).toBe(1)
  })

  test("late row limits guard probes; named damage preserves per-index large-table policies", () => {
    const db = seedMemory()
    db.$client.exec(`INSERT INTO history_fts(part_id, session_id, message_id, project_id, kind, body, body_idx, time_created)
      VALUES ('part', 'session', 'message', 'project', 'user', 'pending', 'pending', 1)`)
    const history = getHistoryFtsRecovery(db)
    const memory = getMemoryFtsRecovery(db)
    getHistoryFtsRecovery(db, { syncRebuildRowLimit: 0 })
    getMemoryFtsRecovery(db, { syncRebuildRowLimit: 0 })
    const probe = spyOn(db, "run")
    try {
      expect(() => Database.use(updateMemory)).toThrow(/malformed|corrupt/i)
      expect(probe).not.toHaveBeenCalled()
    } finally {
      probe.mockRestore()
    }
    expect(triggerCount()).toBe(3)
    expect(migrationPhase()).toBe("done")
    expect(history.recover(db, new Error('fts5: checksum mismatch for table "history_fts_idx"')).status)
      .toBe(HistoryFtsHealStatus.ScheduledFinalize)
    expect(memory.recover(db, new Error('fts5: checksum mismatch for table "memory_fts_idx"')).status)
      .toBe(MemoryFtsHealStatus.SkippedTooLarge)
  })

  test("anonymous errors skip both indexes while their guards are cooling down", () => {
    const db = Database.Client()
    const err = new Error("database disk image is malformed")
    expect(getHistoryFtsRecovery(db).recover(db, err).healed).toBe(true)
    expect(getMemoryFtsRecovery(db).recover(db, err).healed).toBe(true)
    const probe = spyOn(db, "run")
    try {
      expect(() => Database.transaction(() => { throw err })).toThrow(err)
      expect(probe).not.toHaveBeenCalled()
    } finally {
      probe.mockRestore()
    }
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
    expect(checkFtsIntegrity(db, "memory_fts_idx")).toBe(FtsProbe.Corrupt)
    Database.use(updateMemory)
    expect(checkFtsIntegrity(db, "memory_fts_idx")).toBe(FtsProbe.Healthy)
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

  for (const outerUse of [false, true]) {
    test(`committed effect errors never replay a transaction (outer use: ${outerUse})`, () => {
      seedMemory()
      const error = new Error('fts5: checksum mismatch for table "memory_fts_idx"')
      let attempts = 0
      const commit = () => Database.transaction(() => {
        attempts++
        Database.effect(() => { throw error })
      })
      expect(() => outerUse ? Database.use(commit) : commit()).toThrow(error)
      expect(attempts).toBe(1)
    })
  }
})
