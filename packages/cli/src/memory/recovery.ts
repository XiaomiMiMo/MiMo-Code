import { sql } from "drizzle-orm"
import type { Database } from "../storage"
import { isHistoryFtsCorruption } from "../history/recovery"
import { MemoryFtsTable } from "./fts.sql"

export enum MemoryFtsHealStatus {
  NotCorruption,
  InFlight,
  Cooldown,
  Rebuilt,
  Failed,
}

export type MemoryFtsHealResult =
  | { healed: false; status: MemoryFtsHealStatus.NotCorruption | MemoryFtsHealStatus.InFlight | MemoryFtsHealStatus.Cooldown }
  | { healed: false; status: MemoryFtsHealStatus.Failed; error: unknown }
  | { healed: true; status: MemoryFtsHealStatus.Rebuilt; rows: number }

export interface MemoryFtsRecoveryOptions {
  now?: () => number
  baseCooldownMs?: number
  maxCooldownMs?: number
}

const DEFAULT_BASE_COOLDOWN_MS = 30_000
const DEFAULT_MAX_COOLDOWN_MS = 300_000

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

export function createMemoryFtsRecovery(options: MemoryFtsRecoveryOptions = {}) {
  const now = options.now ?? Date.now
  const baseCooldownMs = options.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS
  const maxCooldownMs = options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS

  let inFlight = false
  let failures = 0
  let nextAllowedAt = 0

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
      const rows = db.transaction(
        (tx) => {
          const countRow = tx.select({ n: sql<number>`count(*)` }).from(MemoryFtsTable).get()
          const n = Number(countRow?.n ?? 0)
          for (const stmt of DROP_MEMORY_FTS_TRIGGERS) tx.run(sql.raw(stmt))
          tx.run(sql.raw(`INSERT INTO memory_fts_idx(memory_fts_idx) VALUES('rebuild')`))
          for (const stmt of CREATE_MEMORY_FTS_TRIGGERS) tx.run(sql.raw(stmt))
          return n
        },
        { behavior: "immediate" },
      )
      failures = 0
      nextAllowedAt = now() + baseCooldownMs
      return { healed: true, status: MemoryFtsHealStatus.Rebuilt, rows }
    } catch (healError) {
      failures++
      nextAllowedAt = now() + Math.min(maxCooldownMs, baseCooldownMs * 2 ** (failures - 1))
      return { healed: false, status: MemoryFtsHealStatus.Failed, error: healError }
    } finally {
      inFlight = false
    }
  }

  return {
    recover,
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
  }
  return instance
}

export function withMemoryFtsRecovery<T>(db: ReturnType<typeof Database.Client>, fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    if (!isMemoryFtsCorruption(error)) throw error
    const result = getMemoryFtsRecovery(db).recover(db, error)
    if (!result.healed) throw error
    return fn()
  }
}
