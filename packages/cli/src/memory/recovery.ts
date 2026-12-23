import { sql } from "drizzle-orm"
import type { Database } from "../storage"
import {
  checkFtsIntegrity,
  createFtsRecoveryGuard,
  DEFAULT_FTS_SYNC_REBUILD_ROW_LIMIT,
  FtsProbe,
  isFtsCorruptionError,
  perConnectionRecovery,
  rebuildFtsIndex,
  withFtsRecovery,
  type FtsRecoveryGuardOptions,
} from "../storage/fts-recovery"
import { collectErrorMessage } from "../storage/sqlite-tx"
import { Log } from "../util"
import { MemoryFtsTable } from "./fts.sql"

const log = Log.create({ service: "memory.recovery" })

export enum MemoryFtsHealStatus {
  NotCorruption,
  InFlight,
  Cooldown,
  SkippedTooLarge,
  BaseTableCorrupt,
  Rebuilt,
  Failed,
}

export type MemoryFtsHealResult =
  | {
      healed: false
      status:
        | MemoryFtsHealStatus.NotCorruption
        | MemoryFtsHealStatus.InFlight
        | MemoryFtsHealStatus.Cooldown
    }
  | { healed: false; status: MemoryFtsHealStatus.SkippedTooLarge; rows: number }
  | { healed: false; status: MemoryFtsHealStatus.BaseTableCorrupt | MemoryFtsHealStatus.Failed; error: unknown }
  | { healed: true; status: MemoryFtsHealStatus.Rebuilt; rows: number }

export interface MemoryFtsRecoveryOptions extends FtsRecoveryGuardOptions {
  syncRebuildRowLimit?: number
}

const DROP_MEMORY_FTS_TRIGGERS = [
  "DROP TRIGGER IF EXISTS memory_fts_ai",
  "DROP TRIGGER IF EXISTS memory_fts_ad",
  "DROP TRIGGER IF EXISTS memory_fts_au",
]

const CREATE_MEMORY_FTS_TRIGGERS = [
  `CREATE TRIGGER memory_fts_ai AFTER INSERT ON memory_fts BEGIN
    INSERT INTO memory_fts_idx(rowid, body_idx) VALUES(NEW.id, NEW.body_idx);
  END`,
  `CREATE TRIGGER memory_fts_ad AFTER DELETE ON memory_fts BEGIN
    INSERT INTO memory_fts_idx(memory_fts_idx, rowid, body_idx) VALUES('delete', OLD.id, OLD.body_idx);
  END`,
  `CREATE TRIGGER memory_fts_au AFTER UPDATE ON memory_fts BEGIN
    INSERT INTO memory_fts_idx(memory_fts_idx, rowid, body_idx) VALUES('delete', OLD.id, OLD.body_idx);
    INSERT INTO memory_fts_idx(rowid, body_idx) VALUES(NEW.id, NEW.body_idx);
  END`,
]

export const isMemoryFtsCorruption = isFtsCorruptionError

function isMemoryBaseTableCorrupt(error: unknown): boolean {
  return isMemoryFtsCorruption(error) || /no such table:\s*memory_fts/i.test(collectErrorMessage(error))
}

export function createMemoryFtsRecovery(options: MemoryFtsRecoveryOptions = {}) {
  const guard = createFtsRecoveryGuard(options)
  let syncRebuildRowLimit = options.syncRebuildRowLimit ?? DEFAULT_FTS_SYNC_REBUILD_ROW_LIMIT

  function setOptions(next: MemoryFtsRecoveryOptions) {
    if (next.syncRebuildRowLimit !== undefined) syncRebuildRowLimit = next.syncRebuildRowLimit
  }

  function probe(db: ReturnType<typeof Database.Client>): FtsProbe {
    if (guard.isInFlight() || guard.isInCooldown()) return FtsProbe.Skipped
    if (db.get(sql`SELECT 1 FROM ${MemoryFtsTable} LIMIT 1 OFFSET ${syncRebuildRowLimit}`) != null) return FtsProbe.Skipped
    return checkFtsIntegrity(db, "memory_fts_idx")
  }

  function recover(db: ReturnType<typeof Database.Client>, error: unknown): MemoryFtsHealResult {
    if (!isMemoryFtsCorruption(error)) {
      return { healed: false, status: MemoryFtsHealStatus.NotCorruption }
    }
    if (guard.isInFlight()) {
      return { healed: false, status: MemoryFtsHealStatus.InFlight }
    }
    if (guard.isInCooldown()) {
      return { healed: false, status: MemoryFtsHealStatus.Cooldown }
    }

    guard.begin()
    try {
      // Probe base table first so main-table page corruption is distinguished from FTS shadow
      // corruption without misclassifying transient lock errors (e.g. SQLITE_BUSY).
      let rows: number
      try {
        const countRow = db.select({ n: sql<number>`count(*)` }).from(MemoryFtsTable).get()
        rows = countRow?.n ?? 0
      } catch (baseError) {
        guard.recordFailure()
        if (isMemoryBaseTableCorrupt(baseError)) {
          log.warn("memory_fts base table unreadable; skipping shadow rebuild", { error: String(baseError) })
          return { healed: false, status: MemoryFtsHealStatus.BaseTableCorrupt, error: baseError }
        }
        log.warn("memory_fts base table probe failed transiently", { error: String(baseError) })
        return { healed: false, status: MemoryFtsHealStatus.Failed, error: baseError }
      }

      if (rows > syncRebuildRowLimit) {
        guard.armBaseCooldown()
        log.warn("memory_fts exceeds synchronous rebuild limit", { rows, limit: syncRebuildRowLimit })
        return { healed: false, status: MemoryFtsHealStatus.SkippedTooLarge, rows }
      }

      db.transaction(
        (tx) => rebuildFtsIndex(tx, "memory_fts_idx", DROP_MEMORY_FTS_TRIGGERS, CREATE_MEMORY_FTS_TRIGGERS),
        { behavior: "immediate" },
      )
      guard.recordSuccess(true)
      log.warn("memory fts index recovered", { rows })
      return { healed: true, status: MemoryFtsHealStatus.Rebuilt, rows }
    } catch (healError) {
      guard.recordFailure()
      log.warn("memory fts recovery failed", { error: String(healError) })
      return { healed: false, status: MemoryFtsHealStatus.Failed, error: healError }
    } finally {
      guard.end()
    }
  }

  return { probe, recover, setOptions, reset: guard.reset }
}

export const getMemoryFtsRecovery = perConnectionRecovery(createMemoryFtsRecovery)

export function withMemoryFtsRecovery<T>(db: ReturnType<typeof Database.Client>, fn: () => T): T {
  return withFtsRecovery(db, fn, (client, error) => getMemoryFtsRecovery(client).recover(client, error).healed)
}
