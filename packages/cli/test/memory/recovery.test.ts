// [TP-SE-R5-04] Memory FTS5 shadow index self-healing, cooldown, base-table check & row-limit guard.
import { describe, expect, test } from "bun:test"
import { Database as BunDatabase } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { createMemoryFtsRecovery, MemoryFtsHealStatus, withMemoryFtsRecovery } from "../../src/memory/recovery"

function makeMemoryDb() {
  const sqlite = new BunDatabase(":memory:")
  sqlite.exec(`
    CREATE TABLE memory_fts (
      id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL,
      body TEXT NOT NULL,
      body_idx TEXT NOT NULL DEFAULT '',
      fingerprint TEXT NOT NULL,
      last_indexed_at INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE memory_fts_idx USING fts5(
      body_idx, content='memory_fts', content_rowid='id', tokenize='unicode61 remove_diacritics 1'
    );
    CREATE TRIGGER memory_fts_ai AFTER INSERT ON memory_fts BEGIN
      INSERT INTO memory_fts_idx(rowid, body_idx) VALUES(NEW.id, NEW.body_idx);
    END;
    CREATE TRIGGER memory_fts_ad AFTER DELETE ON memory_fts BEGIN
      INSERT INTO memory_fts_idx(memory_fts_idx, rowid, body_idx) VALUES('delete', OLD.id, OLD.body_idx);
    END;
    CREATE TRIGGER memory_fts_au AFTER UPDATE ON memory_fts BEGIN
      INSERT INTO memory_fts_idx(memory_fts_idx, rowid, body_idx) VALUES('delete', OLD.id, OLD.body_idx);
      INSERT INTO memory_fts_idx(rowid, body_idx) VALUES(NEW.id, NEW.body_idx);
    END;
  `)
  const db = drizzle({ client: sqlite }) as unknown as ReturnType<typeof import("../../src/storage").Database.Client>
  return { sqlite, db }
}

describe("Memory FTS5 self-healing", () => {
  test("rebuilds desynced memory_fts_idx, restores triggers, and retries writes cleanly", () => {
    const { sqlite, db } = makeMemoryDb()
    try {
      sqlite
        .prepare(
          "INSERT INTO memory_fts(path,scope,scope_id,type,body,body_idx,fingerprint,last_indexed_at) VALUES('/m1','global','','free','alpha','alpha','fp1',1)",
        )
        .run()
      sqlite.exec("INSERT INTO memory_fts_idx(memory_fts_idx) VALUES('delete-all')")
      expect(() =>
        sqlite
          .prepare("UPDATE memory_fts SET body='beta', body_idx='beta' WHERE path='/m1'")
          .run(),
      ).toThrow(/malformed|corrupt/i)

      withMemoryFtsRecovery(db, () => {
        sqlite
          .prepare("UPDATE memory_fts SET body='beta', body_idx='beta' WHERE path='/m1'")
          .run()
      })

      expect(() => sqlite.exec("INSERT INTO memory_fts_idx(memory_fts_idx) VALUES('integrity-check')")).not.toThrow()
      expect(
        sqlite.prepare("SELECT count(*) AS n FROM memory_fts_idx WHERE memory_fts_idx MATCH 'beta'").get(),
      ).toEqual({ n: 1 })
    } finally {
      sqlite.close()
    }
  })

  test("enforces cooldown and exponential backoff when rebuild fails", () => {
    const { sqlite, db } = makeMemoryDb()
    try {
      let clock = 1_000
      const recovery = createMemoryFtsRecovery({ now: () => clock, baseCooldownMs: 1_000, maxCooldownMs: 4_000 })
      const err = new Error('fts5: corruption found reading blob 123 from table "memory_fts_idx"')
      expect(recovery.recover(db, err).status).toBe(MemoryFtsHealStatus.Rebuilt)
      expect(recovery.recover(db, err).status).toBe(MemoryFtsHealStatus.Cooldown)

      clock += 1_000
      sqlite.exec("DROP TABLE memory_fts_idx")
      expect(recovery.recover(db, err).status).toBe(MemoryFtsHealStatus.Failed)
      clock += 999
      expect(recovery.recover(db, err).status).toBe(MemoryFtsHealStatus.Cooldown)
      clock += 1
      expect(recovery.recover(db, err).status).toBe(MemoryFtsHealStatus.Failed)
      clock += 1_999
      expect(recovery.recover(db, err).status).toBe(MemoryFtsHealStatus.Cooldown)
      clock += 1
      expect(recovery.recover(db, err).status).toBe(MemoryFtsHealStatus.Failed)
    } finally {
      sqlite.close()
    }
  })

  test("skips synchronous rebuild when memory_fts exceeds syncRebuildRowLimit and flags corrupt base table", () => {
    const { sqlite, db } = makeMemoryDb()
    try {
      for (let i = 0; i < 4; i++) {
        sqlite
          .prepare(
            "INSERT INTO memory_fts(path,scope,scope_id,type,body,body_idx,fingerprint,last_indexed_at) VALUES(?,'global','','free','x','x','fp',1)",
          )
          .run(`/m_${i}`)
      }
      const err = new Error('fts5: corruption found reading blob 7 from table "memory_fts_idx"')
      const recovery = createMemoryFtsRecovery({ syncRebuildRowLimit: 2, baseCooldownMs: 0 })
      const tooLarge = recovery.recover(db, err)
      expect(tooLarge.healed).toBe(false)
      expect(tooLarge.status).toBe(MemoryFtsHealStatus.SkippedTooLarge)

      sqlite.exec("DROP TABLE memory_fts")
      const baseCorrupt = recovery.recover(db, err)
      expect(baseCorrupt.healed).toBe(false)
      expect(baseCorrupt.status).toBe(MemoryFtsHealStatus.BaseTableCorrupt)

      // Transient lock errors (e.g. SQLITE_BUSY) during base-table probe must report Failed,
      // not BaseTableCorrupt.
      const busyDb = {
        select() {
          return {
            from() {
              return {
                get() {
                  throw Object.assign(new Error("SQLITE_BUSY: database is locked"), { code: "SQLITE_BUSY" })
                },
              }
            },
          }
        },
      } as unknown as ReturnType<typeof import("../../src/storage").Database.Client>
      const busyRes = recovery.recover(busyDb, err)
      expect(busyRes.healed).toBe(false)
      expect(busyRes.status).toBe(MemoryFtsHealStatus.Failed)
    } finally {
      sqlite.close()
    }
  })

  test("withMemoryFtsRecovery rethrows without rebuilding when already inside an active transaction", () => {
    const { sqlite, db } = makeMemoryDb()
    try {
      sqlite
        .prepare(
          "INSERT INTO memory_fts(path,scope,scope_id,type,body,body_idx,fingerprint,last_indexed_at) VALUES('/m1','global','','free','alpha','alpha','fp1',1)",
        )
        .run()
      sqlite.exec("INSERT INTO memory_fts_idx(memory_fts_idx) VALUES('delete-all')")
      sqlite.exec("BEGIN IMMEDIATE")
      try {
        expect(() =>
          withMemoryFtsRecovery(db, () => {
            sqlite.prepare("UPDATE memory_fts SET body='beta', body_idx='beta' WHERE path='/m1'").run()
          }),
        ).toThrow(/malformed|corrupt/i)
      } finally {
        if (sqlite.inTransaction) sqlite.exec("ROLLBACK")
      }
      // Index should remain untouched while inside outer tx; top-level call then heals it.
      withMemoryFtsRecovery(db, () => {
        sqlite.prepare("UPDATE memory_fts SET body='beta', body_idx='beta' WHERE path='/m1'").run()
      })
      expect(() => sqlite.exec("INSERT INTO memory_fts_idx(memory_fts_idx) VALUES('integrity-check')")).not.toThrow()
    } finally {
      sqlite.close()
    }
  })
})
