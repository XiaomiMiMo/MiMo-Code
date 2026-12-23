import { sql } from "drizzle-orm"
import type { Database } from "../storage"
import { isSqliteConnectionInTransaction } from "../storage/sqlite-tx"
import { isHistoryFtsCorruption } from "../history/recovery"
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

export interface MemoryFtsRecoveryOptions {
  now?: () => number
  baseCooldownMs?: number
  maxCooldownMs?: number
  syncRebuildRowLimit?: number
}

const DEFAULT_BASE_COOLDOWN_MS = 30_000
const DEFAULT_MAX_COOLDOWN_MS = 300_000
const DEFAULT_SYNC_REBUILD_ROW_LIMIT = 20_000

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

export const isMemoryFtsCorruption = isHistoryFtsCorruption

function isMemoryBaseTableCorrupt(error: unknown): boolean {
  if (isMemoryFtsCorruption(error)) return true
  const seen = new Set<unknown>()
  let cur: unknown = error
  while (cur != null && !seen.has(cur)) {
    seen.add(cur)
    if (typeof cur === "object") {
      const rec = cur as { message?: unknown; cause?: unknown }
      if (typeof rec.message === "string" && /no such table:\s*memory_fts/i.test(rec.message)) return true
      cur = rec.cause
      continue
    }
    if (typeof cur === "string" && /no such table:\s*memory_fts/i.test(cur)) return true
    break
  }
  return false
}

export function createMemoryFtsRecovery(options: MemoryFtsRecoveryOptions = {}) {
  const now = options.now ?? Date.now
  const baseCooldownMs = options.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS
  const maxCooldownMs = options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS
  let syncRebuildRowLimit = options.syncRebuildRowLimit ?? DEFAULT_SYNC_REBUILD_ROW_LIMIT

  let inFlight = false
  let failures = 0
  let nextAllowedAt = 0

  function setOptions(next: MemoryFtsRecoveryOptions) {
    if (next.syncRebuildRowLimit !== undefined) syncRebuildRowLimit = next.syncRebuildRowLimit
  }

  function recover(db: ReturnType<typeof Database.Client>, error: unknown): MemoryFtsHealResult {
    if (!isMemoryFtsCorruption(error)) {
      return { healed: false, status: MemoryFtsHealStatus.NotCorruption }
    }
    if (inFlight) {
      return { healed: false, status: MemoryFtsHealStatus.InFlight }
    }
    const ts = now()
    if (ts < nextAllowedAt) {
      return { healed: false, status: MemoryFtsHealStatus.Cooldown }
    }

    inFlight = true
    try {
      // Probe base table first so main-table page corruption is distinguished from FTS shadow
      // corruption without misclassifying transient lock errors (e.g. SQLITE_BUSY).
      let rows: number
      try {
        const countRow = db.select({ n: sql<number>`count(*)` }).from(MemoryFtsTable).get()
        rows = countRow?.n ?? 0
      } catch (baseError) {
        failures++
        nextAllowedAt = now() + Math.min(maxCooldownMs, baseCooldownMs * 2 ** (failures - 1))
        if (isMemoryBaseTableCorrupt(baseError)) {
          log.warn("memory_fts base table unreadable; skipping shadow rebuild", { error: String(baseError) })
          return { healed: false, status: MemoryFtsHealStatus.BaseTableCorrupt, error: baseError }
        }
        log.warn("memory_fts base table probe failed transiently", { error: String(baseError), failures })
        return { healed: false, status: MemoryFtsHealStatus.Failed, error: baseError }
      }

      if (rows > syncRebuildRowLimit) {
        nextAllowedAt = now() + baseCooldownMs
        log.warn("memory_fts exceeds synchronous rebuild limit", { rows, limit: syncRebuildRowLimit })
        return { healed: false, status: MemoryFtsHealStatus.SkippedTooLarge, rows }
      }

      db.transaction(
        (tx) => {
          for (const stmt of DROP_MEMORY_FTS_TRIGGERS) tx.run(sql.raw(stmt))
          tx.run(sql.raw(`INSERT INTO memory_fts_idx(memory_fts_idx) VALUES('rebuild')`))
          for (const stmt of CREATE_MEMORY_FTS_TRIGGERS) tx.run(sql.raw(stmt))
        },
        { behavior: "immediate" },
      )
      failures = 0
      nextAllowedAt = now() + baseCooldownMs
      log.warn("memory fts index recovered", { rows })
      return { healed: true, status: MemoryFtsHealStatus.Rebuilt, rows }
    } catch (healError) {
      failures++
      nextAllowedAt = now() + Math.min(maxCooldownMs, baseCooldownMs * 2 ** (failures - 1))
      log.warn("memory fts recovery failed", { error: String(healError), failures })
      return { healed: false, status: MemoryFtsHealStatus.Failed, error: healError }
    } finally {
      inFlight = false
    }
  }

  return {
    recover,
    setOptions,
    reset() {
      inFlight = false
      failures = 0
      nextAllowedAt = 0
    },
  }
}

const sharedRecoveries = new WeakMap<ReturnType<typeof Database.Client>, ReturnType<typeof createMemoryFtsRecovery>>()

export function getMemoryFtsRecovery(
  db: ReturnType<typeof Database.Client>,
  options: MemoryFtsRecoveryOptions = {},
) {
  let instance = sharedRecoveries.get(db)
  if (!instance) {
    instance = createMemoryFtsRecovery(options)
    sharedRecoveries.set(db, instance)
  } else if (options.syncRebuildRowLimit !== undefined) {
    instance.setOptions(options)
  }
  return instance
}

export function withMemoryFtsRecovery<T>(db: ReturnType<typeof Database.Client>, fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    if (!isMemoryFtsCorruption(error) || isSqliteConnectionInTransaction(db)) throw error
    const result = getMemoryFtsRecovery(db).recover(db, error)
    if (!result.healed) throw error
    return fn()
  }
}
