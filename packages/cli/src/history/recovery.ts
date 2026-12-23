import { eq, sql } from "drizzle-orm"
import type { Database } from "../storage"
import { isSqliteConnectionInTransaction } from "../storage/sqlite-tx"
import { HistoryFtsTable, HistoryIndexMigrationTable as State } from "./fts.sql"
import { CREATE_FTS_TRIGGERS, DROP_FTS_TRIGGERS, MIGRATION_VERSION, rawExec } from "./migration-batch"

export enum HistoryFtsHealStatus {
  NotCorruption,
  InFlight,
  Cooldown,
  DeferredToMigration,
  Rebuilt,
  ScheduledFinalize,
  Failed,
}

export type HistoryFtsHealResult =
  | { healed: false; status: HistoryFtsHealStatus.NotCorruption | HistoryFtsHealStatus.InFlight | HistoryFtsHealStatus.Cooldown }
  | { healed: false; status: HistoryFtsHealStatus.Failed; error: unknown }
  | { healed: true; status: HistoryFtsHealStatus.DeferredToMigration }
  | { healed: true; status: HistoryFtsHealStatus.Rebuilt; rows: number }
  | { healed: true; status: HistoryFtsHealStatus.ScheduledFinalize; rows: number }

export interface HistoryFtsRecoveryOptions {
  now?: () => number
  baseCooldownMs?: number
  maxCooldownMs?: number
  syncRebuildRowLimit?: number
  onScheduleMigration?: (db: ReturnType<typeof Database.Client>) => void
}

const DEFAULT_BASE_COOLDOWN_MS = 30_000
const DEFAULT_MAX_COOLDOWN_MS = 300_000
const DEFAULT_SYNC_REBUILD_ROW_LIMIT = 20_000
const SQLITE_CORRUPT_VTAB = 267
const CORRUPT_MESSAGE_RE = /fts5:\s*(?:corrupt|checksum mismatch)|SQLITE_CORRUPT_VTAB|database disk image is malformed/i

export function isHistoryFtsCorruption(error: unknown): boolean {
  const seen = new Set<unknown>()
  let cur: unknown = error
  while (cur != null && !seen.has(cur)) {
    seen.add(cur)
    if (typeof cur === "object") {
      const rec = cur as { errcode?: unknown; code?: unknown; message?: unknown; cause?: unknown }
      if (rec.errcode === SQLITE_CORRUPT_VTAB || rec.code === "SQLITE_CORRUPT_VTAB") return true
      if (typeof rec.message === "string" && CORRUPT_MESSAGE_RE.test(rec.message)) return true
      cur = rec.cause
      continue
    }
    if (typeof cur === "string" && CORRUPT_MESSAGE_RE.test(cur)) return true
    break
  }
  return false
}

function hasActiveHistoryFtsTriggers(db: ReturnType<typeof Database.Client>): boolean {
  const row = db.get<{ present?: number }>(
    sql`SELECT 1 AS present FROM sqlite_master WHERE type = 'trigger' AND name IN ('history_fts_ai', 'history_fts_ad', 'history_fts_au') LIMIT 1`,
  )
  return row?.present === 1
}

export function createHistoryFtsRecovery(options: HistoryFtsRecoveryOptions = {}) {
  const now = options.now ?? Date.now
  const baseCooldownMs = options.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS
  const maxCooldownMs = options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS
  const syncRebuildRowLimit = options.syncRebuildRowLimit ?? DEFAULT_SYNC_REBUILD_ROW_LIMIT
  let onScheduleMigration = options.onScheduleMigration

  let inFlight = false
  let failures = 0
  let nextAllowedAt = 0

  function setScheduleMigration(fn?: (db: ReturnType<typeof Database.Client>) => void) {
    if (fn && !onScheduleMigration) onScheduleMigration = fn
  }

  function recover(db: ReturnType<typeof Database.Client>, error: unknown): HistoryFtsHealResult {
    if (!isHistoryFtsCorruption(error)) {
      return { healed: false, status: HistoryFtsHealStatus.NotCorruption }
    }
    if (inFlight) {
      return { healed: false, status: HistoryFtsHealStatus.InFlight }
    }

    // Check active migration state BEFORE cooldown so searches/writes during an unfinished
    // v8 migration or ScheduledFinalize keep receiving DeferredToMigration instead of falling
    // into Cooldown and re-throwing fts5: corrupt.
    try {
      const pendingState = db.select().from(State).where(eq(State.version, MIGRATION_VERSION)).get()
      if (pendingState && pendingState.phase !== "done") {
        // Read-only probe first so concurrent searches during finalize never wait on a write lock
        // or bump schema_cookie when triggers have already been dropped.
        if (hasActiveHistoryFtsTriggers(db)) {
          try {
            db.transaction(
              (tx) => {
                rawExec(tx, DROP_FTS_TRIGGERS)
              },
              { behavior: "immediate" },
            )
          } catch (dropError) {
            // Triggers are still installed, so retrying a write immediately would hit the same
            // corrupt trigger again; report Failed instead of falsely claiming healed: true.
            onScheduleMigration?.(db)
            return { healed: false, status: HistoryFtsHealStatus.Failed, error: dropError }
          }
        }
        onScheduleMigration?.(db)
        return { healed: true, status: HistoryFtsHealStatus.DeferredToMigration }
      }
    } catch {
      /* fall through to full recovery path */
    }

    const ts = now()
    if (ts < nextAllowedAt) {
      return { healed: false, status: HistoryFtsHealStatus.Cooldown }
    }

    inFlight = true
    try {
      const outcome = db.transaction(
        (tx) => {
          const state = tx.select().from(State).where(eq(State.version, MIGRATION_VERSION)).get()
          if (state && state.phase !== "done") {
            rawExec(tx, DROP_FTS_TRIGGERS)
            return { kind: "deferred" as const, rows: 0 }
          }

          const countRow = tx.select({ n: sql<number>`count(*)` }).from(HistoryFtsTable).get()
          const rows = countRow?.n ?? 0

          if (rows > syncRebuildRowLimit) {
            rawExec(tx, DROP_FTS_TRIGGERS)
            tx.insert(State)
              .values({ version: MIGRATION_VERSION, phase: "finalize", cursor: 0, fts_end: 0, part_end: 0 })
              .onConflictDoUpdate({
                target: State.version,
                set: { phase: "finalize", cursor: 0, fts_end: 0, part_end: 0 },
              })
              .run()
            return { kind: "scheduled" as const, rows }
          }

          rawExec(tx, DROP_FTS_TRIGGERS)
          rawExec(tx, [`INSERT INTO history_fts_idx(history_fts_idx) VALUES('rebuild')`])
          rawExec(tx, CREATE_FTS_TRIGGERS)
          return { kind: "rebuilt" as const, rows }
        },
        { behavior: "immediate" },
      )

      failures = 0
      if (outcome.kind === "deferred") {
        onScheduleMigration?.(db)
        return { healed: true, status: HistoryFtsHealStatus.DeferredToMigration }
      }
      if (outcome.kind === "scheduled") {
        onScheduleMigration?.(db)
        return { healed: true, status: HistoryFtsHealStatus.ScheduledFinalize, rows: outcome.rows }
      }
      // Short post-heal cooldown prevents a rebuild storm if underlying storage keeps corrupting immediately.
      nextAllowedAt = now() + baseCooldownMs
      return { healed: true, status: HistoryFtsHealStatus.Rebuilt, rows: outcome.rows }
    } catch (healError) {
      failures++
      const delay = Math.min(maxCooldownMs, baseCooldownMs * 2 ** (failures - 1))
      nextAllowedAt = now() + delay
      return { healed: false, status: HistoryFtsHealStatus.Failed, error: healError }
    } finally {
      inFlight = false
    }
  }

  return {
    recover,
    setScheduleMigration,
    reset() {
      inFlight = false
      failures = 0
      nextAllowedAt = 0
    },
  }
}

const sharedRecoveries = new WeakMap<ReturnType<typeof Database.Client>, ReturnType<typeof createHistoryFtsRecovery>>()

export function getHistoryFtsRecovery(
  db: ReturnType<typeof Database.Client>,
  options: HistoryFtsRecoveryOptions = {},
) {
  let instance = sharedRecoveries.get(db)
  if (!instance) {
    instance = createHistoryFtsRecovery(options)
    sharedRecoveries.set(db, instance)
  } else if (options.onScheduleMigration) {
    instance.setScheduleMigration(options.onScheduleMigration)
  }
  return instance
}

/**
 * Run a top-level DB operation (such as SyncEvent delete projection or external history import)
 * with automatic History FTS5 corruption self-healing and one retry. If already inside an outer
 * SQLite transaction, rethrow so the outermost boundary can cleanly roll back and recover.
 */
export function withHistoryFtsRecovery<T>(
  db: ReturnType<typeof Database.Client>,
  fn: () => T,
  options: HistoryFtsRecoveryOptions = {},
): T {
  try {
    return fn()
  } catch (error) {
    if (!isHistoryFtsCorruption(error) || isSqliteConnectionInTransaction(db)) throw error
    const result = getHistoryFtsRecovery(db, options).recover(db, error)
    if (!result.healed) throw error
    return fn()
  }
}
