import { eq, sql } from "drizzle-orm"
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
  | { healed: boolean; status: HistoryFtsHealStatus.DeferredToMigration }
  | { healed: true; status: HistoryFtsHealStatus.Rebuilt; rows: number }
  | { healed: true; status: HistoryFtsHealStatus.ScheduledFinalize; rows: number }

export interface HistoryFtsRecoveryOptions extends FtsRecoveryGuardOptions {
  syncRebuildRowLimit?: number
  onScheduleMigration?: (db: ReturnType<typeof Database.Client>) => void
}

export const isHistoryFtsCorruption = isFtsCorruptionError

function hasActiveHistoryFtsTriggers(db: Database.TxOrDb): boolean {
  const row = db.get<{ present?: number }>(
    sql`SELECT 1 AS present FROM sqlite_master WHERE type = 'trigger' AND name IN ('history_fts_ai', 'history_fts_ad', 'history_fts_au') LIMIT 1`,
  )
  return row?.present === 1
}

export function createHistoryFtsRecovery(options: HistoryFtsRecoveryOptions = {}) {
  const guard = createFtsRecoveryGuard(options)
  let syncRebuildRowLimit = options.syncRebuildRowLimit ?? DEFAULT_FTS_SYNC_REBUILD_ROW_LIMIT
  let onScheduleMigration = options.onScheduleMigration

  function setOptions(next: HistoryFtsRecoveryOptions) {
    onScheduleMigration ??= next.onScheduleMigration
    if (next.syncRebuildRowLimit !== undefined) syncRebuildRowLimit = next.syncRebuildRowLimit
  }

  function probe(db: ReturnType<typeof Database.Client>): FtsProbe {
    if (guard.isInFlight()) return FtsProbe.Skipped
    const state = db.select().from(State).where(eq(State.version, MIGRATION_VERSION)).get()
    const pending = !!state && state.phase !== "done"
    if (!pending && guard.isInCooldown()) return FtsProbe.Skipped
    if (!hasActiveHistoryFtsTriggers(db)) return FtsProbe.Skipped
    if (db.get(sql`SELECT 1 FROM ${HistoryFtsTable} LIMIT 1 OFFSET ${syncRebuildRowLimit}`) == null) {
      return checkFtsIntegrity(db, "history_fts_idx")
    }

    // FTS5 keeps one docsize row per indexed row. Compare metadata in one read snapshot without
    // taking a writer lock or re-tokenizing large documents. Matching counts do not prove integrity.
    const row = db.get<{ drift: number }>(sql`
      SELECT (SELECT count(*) FROM history_fts) != (SELECT count(*) FROM history_fts_idx_docsize)
        OR (SELECT min(rowid) FROM history_fts) IS NOT (SELECT min(id) FROM history_fts_idx_docsize)
        OR (SELECT max(rowid) FROM history_fts) IS NOT (SELECT max(id) FROM history_fts_idx_docsize) AS drift`)
    return row?.drift === 1 ? FtsProbe.Corrupt : FtsProbe.DeferredCandidate
  }

  function recover(db: ReturnType<typeof Database.Client>, error: unknown): HistoryFtsHealResult {
    if (!isHistoryFtsCorruption(error)) {
      return { healed: false, status: HistoryFtsHealStatus.NotCorruption }
    }
    if (guard.isInFlight()) {
      return { healed: false, status: HistoryFtsHealStatus.InFlight }
    }

    let pending = false
    guard.begin()
    try {
      // Searches may return an empty result during migration, but a write needs an actual repair to retry.
      const before = db.select().from(State).where(eq(State.version, MIGRATION_VERSION)).get()
      pending = !!before && before.phase !== "done"
      if (pending && !hasActiveHistoryFtsTriggers(db)) {
        onScheduleMigration?.(db)
        return { healed: false, status: HistoryFtsHealStatus.DeferredToMigration }
      }
      if (!pending && guard.isInCooldown()) {
        return { healed: false, status: HistoryFtsHealStatus.Cooldown }
      }

      const outcome = db.transaction(
        (tx) => {
          // Another connection may have completed migration while we waited for the writer lock.
          const state = tx.select().from(State).where(eq(State.version, MIGRATION_VERSION)).get()
          if (state && state.phase !== "done") {
            const active = hasActiveHistoryFtsTriggers(tx)
            if (active) rawExec(tx, DROP_FTS_TRIGGERS)
            return { kind: "deferred" as const, changed: active }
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

          rebuildFtsIndex(tx, "history_fts_idx", DROP_FTS_TRIGGERS, CREATE_FTS_TRIGGERS)
          return { kind: "rebuilt" as const, rows }
        },
        { behavior: "immediate" },
      )

      if (outcome.kind === "deferred") {
        guard.recordSuccess(false)
        onScheduleMigration?.(db)
        return { healed: outcome.changed, status: HistoryFtsHealStatus.DeferredToMigration }
      }
      if (outcome.kind === "scheduled") {
        guard.recordSuccess(false)
        onScheduleMigration?.(db)
        return { healed: true, status: HistoryFtsHealStatus.ScheduledFinalize, rows: outcome.rows }
      }
      // Short post-heal cooldown prevents a rebuild storm if underlying storage keeps corrupting immediately.
      guard.recordSuccess(true)
      return { healed: true, status: HistoryFtsHealStatus.Rebuilt, rows: outcome.rows }
    } catch (healError) {
      guard.recordFailure()
      if (pending) onScheduleMigration?.(db)
      return { healed: false, status: HistoryFtsHealStatus.Failed, error: healError }
    } finally {
      guard.end()
    }
  }

  return { probe, recover, setOptions, reset: guard.reset }
}

export const getHistoryFtsRecovery = perConnectionRecovery(createHistoryFtsRecovery)

export function withHistoryFtsRecovery<T>(
  db: ReturnType<typeof Database.Client>,
  fn: () => T,
  options: HistoryFtsRecoveryOptions = {},
): T {
  return withFtsRecovery(db, fn, (client, error) => getHistoryFtsRecovery(client, options).recover(client, error).healed)
}
