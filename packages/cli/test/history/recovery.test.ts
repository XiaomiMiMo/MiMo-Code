// [TP-SE-R5-04] History FTS5 corruption detection, self-healing, node:sqlite recovery & MBT invariants.
import { afterEach, describe, expect, test } from "bun:test"
import { Database as BunDatabase } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  createHistoryFtsRecovery,
  getHistoryFtsRecovery,
  HistoryFtsHealStatus,
  isHistoryFtsCorruption,
  withHistoryFtsRecovery,
} from "../../src/history/recovery"
import { CREATE_FTS_TRIGGERS, DROP_FTS_TRIGGERS, migrateIndexBatch, MIGRATION_VERSION } from "../../src/history/migration-batch"
import { deleteHistoryRows, upsertHistoryBody } from "../../src/history/chunk-write"
import { startIndexMigration, stopIndexMigration } from "../../src/history/migration"

function makeTestDb(file = ":memory:") {
  const sqlite = new BunDatabase(file, { create: true })
  sqlite.exec(`
    CREATE TABLE part (
      id TEXT PRIMARY KEY NOT NULL,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE session (
      id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL
    );
    CREATE TABLE history_fts (
      part_id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT '',
      tool_name TEXT,
      body TEXT NOT NULL,
      body_idx TEXT NOT NULL DEFAULT '',
      time_created INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE history_fts_idx USING fts5(
      body_idx,
      content='history_fts',
      content_rowid='rowid',
      tokenize='unicode61'
    );
    ${CREATE_FTS_TRIGGERS.join(";\n")};
    CREATE TABLE history_index_migration (
      version INTEGER PRIMARY KEY NOT NULL,
      phase TEXT NOT NULL,
      cursor INTEGER NOT NULL,
      fts_end INTEGER NOT NULL,
      part_end INTEGER NOT NULL
    );
    INSERT INTO history_index_migration VALUES (${MIGRATION_VERSION}, 'done', 0, 0, 0);
    INSERT INTO session VALUES ('ses_1', 'proj_1');
    INSERT INTO message VALUES ('msg_1', 'ses_1', 1, 1, '{"role":"assistant"}');
  `)
  const db = drizzle({ client: sqlite }) as unknown as ReturnType<typeof import("../../src/storage").Database.Client>
  return { sqlite, db }
}

function seedRow(db: ReturnType<typeof makeTestDb>["db"], partId: string, body: string, time = 1) {
  upsertHistoryBody(db, {
    part_id: partId,
    session_id: "ses_1",
    message_id: "msg_1",
    project_id: "proj_1",
    kind: "assistant_text",
    tool_name: null,
    body,
    body_idx: body,
    time_created: time,
  })
}

function triggerNames(sqlite: BunDatabase): string[] {
  return (
    sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'history_fts_%' ORDER BY name")
      .all() as { name: string }[]
  ).map((r) => r.name)
}

function readVarint(buf: Uint8Array, start: number): { value: bigint; next: number } {
  let value = 0n
  let pos = start
  for (let i = 0; i < 8; i++) {
    const b = BigInt(buf[pos++]!)
    value = (value << 7n) | (b & 0x7fn)
    if ((b & 0x80n) === 0n) return { value, next: pos }
  }
  value = (value << 8n) | BigInt(buf[pos++]!)
  return { value, next: pos }
}

/**
 * Corrupts the 2-byte `szLeaf` header (bytes 2..3) of matching FTS5 segment blobs directly inside
 * the 4KB SQLite table B-tree leaf pages so `fts5LeafRead` emits the exact production error:
 * `fts5: corruption found reading blob <id> from table "history_fts_idx"`.
 */
function corruptSegmentLeafHeaders(dbPath: string, targetRowids: ReadonlySet<bigint>): number {
  const buf = new Uint8Array(readFileSync(dbPath))
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const pageSize = view.getUint16(16) || 65536
  const matched = new Set<bigint>()

  for (let pageOff = 0; pageOff + pageSize <= buf.length; pageOff += pageSize) {
    const hdrOff = pageOff === 0 ? 100 : 0
    if (buf[pageOff + hdrOff] !== 0x0d) continue // table B-tree leaf page only
    const cellCount = view.getUint16(pageOff + hdrOff + 3)
    const ptrArray = pageOff + hdrOff + 8

    for (let i = 0; i < cellCount; i++) {
      const cellOff = pageOff + view.getUint16(ptrArray + i * 2)
      const payload = readVarint(buf, cellOff)
      const rowid = readVarint(buf, payload.next)
      if (!targetRowids.has(rowid.value)) continue

      // Table record: header_len varint, serial_type(id), serial_type(block), then body bytes (id is INTEGER PK -> serial type 0, 0 bytes)
      const recStart = rowid.next
      const recHdr = readVarint(buf, recStart)
      const bodyStart = recStart + Number(recHdr.value)
      if (bodyStart + 4 <= pageOff + pageSize) {
        buf[bodyStart + 2] = 0xff
        buf[bodyStart + 3] = 0xff
        matched.add(rowid.value)
      }
    }
  }

  writeFileSync(dbPath, buf)
  return matched.size
}

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore cleanup race */
    }
  }
})

describe("History FTS5 corruption detection & self-healing", () => {
  test("isHistoryFtsCorruption matches FTS5 corruption errors across cause chains and rejects non-corruption errors", () => {
    expect(isHistoryFtsCorruption(new Error('fts5: corruption found reading blob 3161095929857 from table "history_fts_idx"'))).toBe(true)
    expect(isHistoryFtsCorruption({ cause: new Error("database disk image is malformed") })).toBe(true)
    expect(isHistoryFtsCorruption({ cause: { errcode: 267, message: "vtab error" } })).toBe(true)
    expect(isHistoryFtsCorruption(new Error("SQLITE_BUSY: database is locked"))).toBe(false)
    expect(isHistoryFtsCorruption(new Error("UNIQUE constraint failed: history_fts.part_id"))).toBe(false)
    expect(isHistoryFtsCorruption(null)).toBe(false)
  })

  test("recover() rebuilds corrupted FTS5 shadow index, restores triggers, and passes integrity-check", () => {
    const { sqlite, db } = makeTestDb()
    try {
      seedRow(db, "prt_1", "alpha beta gamma", 1)
      seedRow(db, "prt_2", "delta epsilon", 2)
      // Empty the external-content FTS5 index while triggers remain active -> real write corruption
      sqlite.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('delete-all')")
      expect(() => seedRow(db, "prt_1", "updated alpha", 3)).toThrow(/malformed|corrupt/i)

      const recovery = createHistoryFtsRecovery({ now: () => 1_000 })
      const res = recovery.recover(db, new Error('fts5: corruption found reading blob 3161095929857 from table "history_fts_idx"'))
      expect(res).toEqual({ healed: true, status: HistoryFtsHealStatus.Rebuilt, rows: 2 })
      expect(triggerNames(sqlite)).toEqual(["history_fts_ad", "history_fts_ai", "history_fts_au"])
      expect(() => sqlite.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('integrity-check')")).not.toThrow()
      expect(() => seedRow(db, "prt_1", "updated alpha", 3)).not.toThrow()
      expect(
        sqlite.prepare("SELECT count(*) AS n FROM history_fts_idx WHERE history_fts_idx MATCH 'updated'").get(),
      ).toEqual({ n: 1 })
      expect(
        sqlite.prepare("SELECT count(*) AS n FROM history_fts_idx WHERE history_fts_idx MATCH 'delta'").get(),
      ).toEqual({ n: 1 })
    } finally {
      sqlite.close()
    }
  })

  test("recover() enforces post-heal cooldown and exponential backoff on persistent failure", () => {
    const { sqlite, db } = makeTestDb()
    try {
      let clock = 10_000
      const recovery = createHistoryFtsRecovery({
        now: () => clock,
        baseCooldownMs: 1_000,
        maxCooldownMs: 4_000,
      })
      const err = new Error('fts5: corruption found reading blob 3161095929857 from table "history_fts_idx"')

      // First heal succeeds and arms base cooldown
      expect(recovery.recover(db, err).status).toBe(HistoryFtsHealStatus.Rebuilt)
      expect(recovery.recover(db, err)).toEqual({ healed: false, status: HistoryFtsHealStatus.Cooldown })

      // Drop history_fts_idx so rebuild throws -> failure #1 backs off 1000ms
      clock += 1_000
      sqlite.exec("DROP TABLE history_fts_idx")
      const f1 = recovery.recover(db, err)
      expect(f1.healed).toBe(false)
      expect(f1.status).toBe(HistoryFtsHealStatus.Failed)
      clock += 999
      expect(recovery.recover(db, err).status).toBe(HistoryFtsHealStatus.Cooldown)

      // Failure #2 backs off 2000ms
      clock += 1
      expect(recovery.recover(db, err).status).toBe(HistoryFtsHealStatus.Failed)
      clock += 1_999
      expect(recovery.recover(db, err).status).toBe(HistoryFtsHealStatus.Cooldown)

      // Failure #3 backs off 4000ms (capped at maxCooldownMs)
      clock += 1
      expect(recovery.recover(db, err).status).toBe(HistoryFtsHealStatus.Failed)
      clock += 3_999
      expect(recovery.recover(db, err).status).toBe(HistoryFtsHealStatus.Cooldown)
      clock += 1
      expect(recovery.recover(db, err).status).toBe(HistoryFtsHealStatus.Failed)
    } finally {
      sqlite.close()
    }
  })

  test("recover() defers to unfinished background migration without recreating triggers", () => {
    const { sqlite, db } = makeTestDb()
    try {
      sqlite.exec(`UPDATE history_index_migration SET phase='repair', cursor=0, fts_end=10, part_end=10 WHERE version=${MIGRATION_VERSION}`)
      let scheduled = 0
      const recovery = createHistoryFtsRecovery({
        onScheduleMigration: () => {
          scheduled++
        },
      })
      const res = recovery.recover(db, new Error("database disk image is malformed"))
      expect(res).toEqual({ healed: true, status: HistoryFtsHealStatus.DeferredToMigration })
      expect(triggerNames(sqlite)).toEqual([])
      expect(scheduled).toBe(1)
    } finally {
      sqlite.close()
    }
  })

  test("recover() schedules background finalize when row count exceeds syncRebuildRowLimit", () => {
    const { sqlite, db } = makeTestDb()
    try {
      for (let i = 1; i <= 5; i++) seedRow(db, `prt_${i}`, `rowtoken_${i}`, i)
      let scheduled = 0
      const recovery = createHistoryFtsRecovery({
        syncRebuildRowLimit: 2,
        onScheduleMigration: () => {
          scheduled++
        },
      })
      const res = recovery.recover(db, new Error('fts5: corruption found reading blob 3161095929857 from table "history_fts_idx"'))
      expect(res).toEqual({ healed: true, status: HistoryFtsHealStatus.ScheduledFinalize, rows: 5 })
      expect(scheduled).toBe(1)
      expect(triggerNames(sqlite)).toEqual([])
      expect(
        sqlite.prepare(`SELECT phase FROM history_index_migration WHERE version=${MIGRATION_VERSION}`).get(),
      ).toEqual({ phase: "finalize" })

      // Subsequent write succeeds while triggers are off, then migrateIndexBatch finalize rebuilds & restores triggers
      seedRow(db, "prt_6", "rowtoken_6", 6)
      expect(migrateIndexBatch(db)).toBe(false)
      expect(triggerNames(sqlite)).toEqual(["history_fts_ad", "history_fts_ai", "history_fts_au"])
      expect(() => sqlite.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('integrity-check')")).not.toThrow()
      expect(
        sqlite.prepare("SELECT count(*) AS n FROM history_fts_idx WHERE history_fts_idx MATCH 'rowtoken_6'").get(),
      ).toEqual({ n: 1 })
    } finally {
      sqlite.close()
    }
  })

  test("real node:sqlite (3.53.4) corrupted-segment-blob error auto-heals and retries write cleanly", () => {
    const cwd = fileURLToPath(new URL("../../", import.meta.url))
    const fixture = fileURLToPath(new URL("./fixtures/node-sqlite-recovery.ts", import.meta.url))
    const dir = mkdtempSync(join(tmpdir(), "history-node-recovery-"))
    tempDirs.push(dir)
    const dbPath = join(dir, "mimocode.db")
    const outfile = join(dir, "node-sqlite-recovery.mjs")

    // Seed a real multi-level FTS5 WAL DB with nWriteCounter % 64 == 63, then corrupt the 2-byte
    // szLeaf header of L1 segment pgno=1 blobs on disk so the very next write triggers the exact
    // `fts5: corruption found reading blob <id> from table "history_fts_idx"` error in node:sqlite.
    const targetIds = new Set<bigint>()
    const sqlite = new BunDatabase(dbPath, { create: true })
    try {
      sqlite.exec(`
        PRAGMA page_size = 4096;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE history_fts (
          part_id TEXT PRIMARY KEY NOT NULL,
          session_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT '',
          tool_name TEXT,
          body TEXT NOT NULL,
          body_idx TEXT NOT NULL DEFAULT '',
          time_created INTEGER NOT NULL
        );
        CREATE VIRTUAL TABLE history_fts_idx USING fts5(
          body_idx, content='history_fts', content_rowid='rowid', tokenize='unicode61'
        );
        ${CREATE_FTS_TRIGGERS.join(";\n")};
        CREATE TABLE history_index_migration (
          version INTEGER PRIMARY KEY NOT NULL,
          phase TEXT NOT NULL,
          cursor INTEGER NOT NULL,
          fts_end INTEGER NOT NULL,
          part_end INTEGER NOT NULL
        );
        INSERT INTO history_index_migration VALUES (${MIGRATION_VERSION}, 'done', 0, 0, 0);
      `)
      const ins = sqlite.prepare("INSERT INTO history_fts VALUES (?,?,?,?,?,?,?,?,?)")
      sqlite.exec("INSERT INTO history_fts_idx(history_fts_idx, rank) VALUES('automerge', 0)")
      let doc = 0
      const writeDoc = (words: number, tag: string) => {
        doc++
        const body = Array.from({ length: words }, (_, k) => `t${doc}_${k}_${tag}`).join(" ")
        ins.run(`prt_${doc}`, "ses_1", "msg_1", "proj_1", "assistant_text", null, body, body, doc)
      }
      for (let b = 0; b < 5; b++) {
        for (let k = 0; k < 16; k++) writeDoc(120, `b${b}`)
      }
      sqlite.exec("INSERT INTO history_fts_idx(history_fts_idx, rank) VALUES('automerge', 4)")
      const readWriteCounter = () => {
        const buf = (sqlite.prepare("SELECT block FROM history_fts_idx_data WHERE id=10").get() as { block: Uint8Array }).block
        let pos = 4
        const getVarint = () => {
          let v = 0
          for (let i = 0; i < 8; i++) {
            const byte = buf[pos++]!
            v = v * 128 + (byte & 0x7f)
            if ((byte & 0x80) === 0) return v
          }
          return v * 256 + buf[pos++]!
        }
        getVarint() // nLevel
        getVarint() // nSegment
        return getVarint()
      }
      while (readWriteCounter() % 64 !== 63) writeDoc(10, "pad")
      const rows = sqlite
        .prepare("SELECT id FROM history_fts_idx_data WHERE id > 100")
        .all() as { id: number }[]
      for (const row of rows) {
        const id = BigInt(row.id)
        if ((id & ((1n << 37n) - 1n)) === 1n && (id >> 37n) >= 17n) {
          targetIds.add(id)
        }
      }
      expect(targetIds.size).toBeGreaterThan(0)
      sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    } finally {
      sqlite.close()
    }

    expect(corruptSegmentLeafHeaders(dbPath, targetIds)).toBe(targetIds.size)

    const build = spawnSync(
      process.execPath,
      ["build", fixture, "--target=node", "--outfile", outfile, "--external", "node:sqlite"],
      { cwd, encoding: "utf8" },
    )
    expect(build.status, build.stderr).toBe(0)
    const home = join(dir, "engine-home")
    const run = spawnSync("node", [outfile, dbPath], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, MIMOCODE_HOME: home },
    })
    expect(run.status, run.stderr).toBe(0)
    // Standalone SQLite recovery must not initialize the engine's cache or log directories.
    expect(existsSync(home)).toBe(false)
    const parsed = JSON.parse(run.stdout.trim().split("\n").filter(Boolean).pop()!)
    expect(parsed.ok).toBe(true)
    expect(parsed.firstError).toMatch(/fts5: corruption found reading blob \d+ from table "history_fts_idx"/)
    expect(parsed.newHits).toBe(1)
    expect(parsed.oldHits).toBe(1)
    expect(parsed.manualTxHits).toBe(1)
    expect(parsed.manualNestedHits).toBe(1)
  })

  test("recover() keeps returning DeferredToMigration without tripping 30s cooldown during active finalize/migration", () => {
    const { sqlite, db } = makeTestDb()
    try {
      for (let i = 0; i < 5; i++) {
        upsertHistoryBody(db as never, {
          part_id: `prt_large_${i}`,
          session_id: "ses_1",
          message_id: "msg_1",
          project_id: "proj_1",
          kind: "assistant_text",
          tool_name: null,
          body: `large body ${i}`,
          body_idx: `large body ${i}`,
          time_created: i,
        })
      }
      let clock = 5_000
      let scheduled = 0
      const recovery = createHistoryFtsRecovery({
        now: () => clock,
        baseCooldownMs: 30_000,
        syncRebuildRowLimit: 3,
        onScheduleMigration: () => {
          scheduled++
        },
      })
      const err = new Error('fts5: corruption found reading blob 99 from table "history_fts_idx"')
      const first = recovery.recover(db as never, err)
      expect(first.healed).toBe(true)
      expect(first.status).toBe(HistoryFtsHealStatus.ScheduledFinalize)
      // Immediately following queries/writes (0ms later, still within 30s) must keep getting
      // DeferredToMigration instead of failing with Cooldown, and must NOT open a write tx
      // or bump schema_version once triggers are already dropped.
      const cookieBefore = (sqlite.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version
      const second = recovery.recover(db as never, err)
      expect(second.healed).toBe(false)
      expect(second.status).toBe(HistoryFtsHealStatus.DeferredToMigration)
      expect(scheduled).toBe(2)
      const cookieAfter = (sqlite.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version
      expect(cookieAfter).toBe(cookieBefore)
    } finally {
      sqlite.close()
    }
  })

  test("getHistoryFtsRecovery attaches onScheduleMigration even when first caller omitted options", () => {
    const { sqlite, db } = makeTestDb()
    try {
      sqlite
        .prepare("INSERT OR REPLACE INTO history_index_migration(version,phase,cursor,fts_end,part_end) VALUES(?, 'finalize', 0, 0, 0)")
        .run(MIGRATION_VERSION)
      // First lookup without options
      getHistoryFtsRecovery(db as never)
      let scheduled = 0
      const err = new Error('fts5: corruption found reading blob 88 from table "history_fts_idx"')
      const res = getHistoryFtsRecovery(db as never, {
        onScheduleMigration: () => {
          scheduled++
        },
      }).recover(db as never, err)
      expect(res.status).toBe(HistoryFtsHealStatus.DeferredToMigration)
      expect(scheduled).toBe(1)
    } finally {
      sqlite.close()
    }
  })

  test("withHistoryFtsRecovery heals corrupted history_fts_idx triggered by part deletion (history_part_ad)", () => {
    const { sqlite, db } = makeTestDb()
    try {
      sqlite.exec(`
        CREATE TRIGGER history_part_ad AFTER DELETE ON part BEGIN
          DELETE FROM history_fts
          WHERE part_id = OLD.id
             OR (part_id >= OLD.id || '#' AND part_id < OLD.id || '$');
        END;
      `)
      sqlite
        .prepare("INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES('prt_del','msg_1','ses_1',1,1,'{}')")
        .run()
      upsertHistoryBody(db as never, {
        part_id: "prt_del",
        session_id: "ses_1",
        message_id: "msg_1",
        project_id: "proj_1",
        kind: "assistant_text",
        tool_name: null,
        body: "to be deleted",
        body_idx: "to be deleted",
        time_created: 1,
      })
      sqlite.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('delete-all')")
      // Deleting from part fires history_part_ad → history_fts_ad → corrupt external-content delete
      withHistoryFtsRecovery(db as never, () => {
        db.transaction((tx) => {
          ;(tx as unknown as { $client?: BunDatabase }).$client?.prepare("DELETE FROM part WHERE id = 'prt_del'").run()
            ?? sqlite.prepare("DELETE FROM part WHERE id = 'prt_del'").run()
        })
      })
      expect(sqlite.prepare("SELECT count(*) AS n FROM part WHERE id = 'prt_del'").get()).toEqual({ n: 0 })
      expect(sqlite.prepare("SELECT count(*) AS n FROM history_fts WHERE part_id = 'prt_del'").get()).toEqual({ n: 0 })
      expect(() => sqlite.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('integrity-check')")).not.toThrow()
    } finally {
      sqlite.close()
    }
  })

  test("recover() returns Failed (not healed: true) when DROP_FTS_TRIGGERS throws during pending migration", () => {
    const { sqlite, db } = makeTestDb()
    try {
      sqlite
        .prepare("INSERT OR REPLACE INTO history_index_migration(version,phase,cursor,fts_end,part_end) VALUES(?, 'repair', 0, 10, 0)")
        .run(MIGRATION_VERSION)
      // Triggers are still active on history_fts; simulate SQLITE_BUSY when attempting DROP_FTS_TRIGGERS.
      const busyOnTxDb = Object.create(db) as ReturnType<typeof import("../../src/storage").Database.Client>
      busyOnTxDb.transaction = (() => {
        throw Object.assign(new Error("SQLITE_BUSY: database is locked"), { code: "SQLITE_BUSY" })
      }) as typeof db.transaction
      let scheduled = 0
      const recovery = createHistoryFtsRecovery({
        onScheduleMigration: () => {
          scheduled++
        },
      })
      const err = new Error('fts5: corruption found reading blob 77 from table "history_fts_idx"')
      const res = recovery.recover(busyOnTxDb, err)
      expect(res.healed).toBe(false)
      expect(res.status).toBe(HistoryFtsHealStatus.Failed)
      expect(scheduled).toBe(1)
    } finally {
      sqlite.close()
    }
  })
})

describe("Model-based state machine property test (MBT) for history_fts invariants", () => {
  function mulberry32(seed: number) {
    let a = seed >>> 0
    return () => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  test("preserves trigger safety, write atomicity, cooldown bounds, and convergence across 25 randomized traces", () => {
    const partPool = ["prt_a", "prt_b", "prt_c", "prt_d", "prt_e", "prt_f"]

    for (let seed = 1; seed <= 25; seed++) {
      const rand = mulberry32(seed * 9973)
      const { sqlite, db } = makeTestDb()
      let clock = 100_000
      const recovery = createHistoryFtsRecovery({
        now: () => clock,
        baseCooldownMs: 500,
        maxCooldownMs: 2_000,
        syncRebuildRowLimit: seed % 3 === 0 ? 2 : 100,
      })

      const expected = new Map<string, string>()
      const pending = new Map<string, string | null>()
      let migrationPending = false
      let shadowCorrupt = false
      let ver = 0

      const syncPartTable = (partId: string, token: string | null) => {
        if (token === null) {
          sqlite.prepare("DELETE FROM part WHERE id = ?").run(partId)
          return
        }
        sqlite
          .prepare("INSERT OR REPLACE INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES(?,'msg_1','ses_1',1,1,?)")
          .run(partId, JSON.stringify({ type: "text", text: token }))
      }

      const flushBuffer = () => {
        if (pending.size === 0) return
        const entries = [...pending.entries()]
        pending.clear()
        const applyAll = () => {
          db.transaction(
            (tx: any) => {
              for (const [pid, token] of entries) {
                if (token === null) {
                  deleteHistoryRows(tx, pid)
                } else {
                  upsertHistoryBody(tx, {
                    part_id: pid,
                    session_id: "ses_1",
                    message_id: "msg_1",
                    project_id: "proj_1",
                    kind: "assistant_text",
                    tool_name: null,
                    body: token,
                    body_idx: token,
                    time_created: ++ver,
                  })
                }
              }
            },
            { behavior: "immediate" },
          )
        }
        try {
          applyAll()
        } catch (err) {
          const healed = recovery.recover(db, err)
          if (healed.healed) {
            shadowCorrupt = false
            if (healed.status === HistoryFtsHealStatus.ScheduledFinalize) migrationPending = true
            applyAll()
          } else {
            // Invariant 2 (Atomicity): failed batch leaves committed content untouched
            return
          }
        }
        for (const [pid, token] of entries) {
          if (token === null) expected.delete(pid)
          else expected.set(pid, token)
        }
      }

      const assertInvariants = () => {
        const triggers = triggerNames(sqlite)
        const triggersOn = triggers.length === 3
        // Invariant 1 (Trigger safety): while migration is pending, triggers must never remain on
        if (migrationPending) {
          expect(triggers.length).toBe(0)
        }
        // When triggers are on and shadow isn't actively injected-corrupt, FTS5 integrity must hold
        if (triggersOn && !shadowCorrupt) {
          expect(() => sqlite.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('integrity-check')")).not.toThrow()
        }
        // Committed content table always equals reference model
        const actualRows = sqlite
          .prepare("SELECT part_id, body FROM history_fts ORDER BY part_id")
          .all() as { part_id: string; body: string }[]
        const actualMap = new Map(actualRows.map((r) => [r.part_id, r.body]))
        expect(actualMap).toEqual(expected)
      }

      try {
        for (let step = 0; step < 50; step++) {
          clock += 200
          const r = rand()
          const pid = partPool[Math.floor(rand() * partPool.length)]!

          if (r < 0.35) {
            const tok = `mbt_s${seed}_k${step}_${pid}`
            syncPartTable(pid, tok)
            pending.set(pid, tok)
          } else if (r < 0.5) {
            syncPartTable(pid, null)
            pending.set(pid, null)
            flushBuffer()
          } else if (r < 0.72) {
            flushBuffer()
          } else if (r < 0.82 && !migrationPending && expected.size > 0) {
            // Simulate v8 DDL migration followed immediately by startIndexMigration
            sqlite.exec(`
              ${DROP_FTS_TRIGGERS.join(";\n")};
              DROP TABLE history_fts_idx;
              CREATE VIRTUAL TABLE history_fts_idx USING fts5(body_idx, content='history_fts', content_rowid='rowid', tokenize='unicode61');
              ${CREATE_FTS_TRIGGERS.join(";\n")};
              INSERT OR REPLACE INTO history_index_migration
              SELECT ${MIGRATION_VERSION}, 'clean', 0, COALESCE((SELECT MAX(rowid) FROM history_fts), 0), COALESCE((SELECT MAX(rowid) FROM part), 0);
            `)
            startIndexMigration(db)
            stopIndexMigration(db)
            migrationPending = true
            shadowCorrupt = false
          } else if (r < 0.92 && migrationPending) {
            const more = migrateIndexBatch(db)
            if (!more) {
              migrationPending = false
              shadowCorrupt = false
            }
            const rows = sqlite.prepare("SELECT part_id, body FROM history_fts").all() as { part_id: string; body: string }[]
            expected.clear()
            for (const row of rows) expected.set(row.part_id, row.body)
          } else if (!migrationPending && expected.size > 0) {
            // Inject external-content FTS5 desync while triggers remain on
            sqlite.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('delete-all')")
            shadowCorrupt = true
          }

          assertInvariants()
        }

        // Liveness / Convergence: advance clock past cooldown, drain buffer + migration, assert full health & recall
        clock += 5_000
        flushBuffer()
        let guard = 0
        while (migrationPending && guard++ < 50) {
          if (!migrateIndexBatch(db)) migrationPending = false
        }
        if (shadowCorrupt) {
          const healed = recovery.recover(db, new Error("database disk image is malformed"))
          expect(healed.healed).toBe(true)
          while (migrateIndexBatch(db)) {
            /* finish scheduled finalize if any */
          }
          shadowCorrupt = false
        }
        expect(triggerNames(sqlite)).toEqual(["history_fts_ad", "history_fts_ai", "history_fts_au"])
        expect(() => sqlite.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('integrity-check')")).not.toThrow()
        for (const [pid, tok] of expected) {
          const hit = sqlite
            .prepare(
              `SELECT history_fts.part_id AS id FROM history_fts_idx
               CROSS JOIN history_fts ON history_fts.rowid = history_fts_idx.rowid
               WHERE history_fts_idx MATCH ?`,
            )
            .all(tok) as { id: string }[]
          expect(hit.map((h) => h.id)).toEqual([pid])
        }
      } finally {
        stopIndexMigration(db)
        sqlite.close()
      }
    }
  })
})
