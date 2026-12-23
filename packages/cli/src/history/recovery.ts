import { eq, sql } from "drizzle-orm"
import type { Database } from "../storage"
import {
  createFtsRecoveryGuard,
  DEFAULT_FTS_SYNC_REBUILD_ROW_LIMIT,
  isFtsCorruptionError,
  perConnectionRecovery,
  rebuildFtsIndex,
  withFtsRecovery,
  type FtsRecoveryGuardOptions,
} from "../storage/fts-recovery"
import { Log } from "../util"
import { HistoryFtsTable, HistoryIndexMigrationTable as State } from "./fts.sql"
import { CREATE_FTS_TRIGGERS, DROP_FTS_TRIGGERS, MIGRATION_VERSION, rawExec } from "./migration-batch"

const log = Log.create({ service: "history.recovery" })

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

export interface HistoryFtsRecoveryOptions extends FtsRecoveryGuardOptions {
  syncRebuildRowLimit?: number
  onScheduleMigration?: (db: ReturnType<typeof Database.Client>) => void
}

export const isHistoryFtsCorruption = isFtsCorruptionError

function hasActiveHistoryFtsTriggers(db: ReturnType<typeof Database.Client>): boolean {
  const row = db.get<{ present?: number }>(
    sql`SELECT 1 AS present FROM sqlite_master WHERE type = 'trigger' AND name IN ('history_fts_ai', 'history_fts_ad', 'history_fts_au') LIMIT 1`,
  )
  return row?.present === 1
}

export function createHistoryFtsRecovery(options: HistoryFtsRecoveryOptions = {}) {
  const guard = createFtsRecoveryGuard(options)
  const syncRebuildRowLimit = options.syncRebuildRowLimit ?? DEFAULT_FTS_SYNC_REBUILD_ROW_LIMIT
  let onScheduleMigration = options.onScheduleMigration

  function setOptions(next: HistoryFtsRecoveryOptions) {
    onScheduleMigration ??= next.onScheduleMigration
  }

  function recover(db: ReturnType<typeof Database.Client>, error: unknown): HistoryFtsHealResult {
    if (!isHistoryFtsCorruption(error)) {
      return { healed: false, status: HistoryFtsHealStatus.NotCorruption }
    }
    if (guard.isInFlight()) {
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

    if (guard.isInCooldown()) {
      return { healed: false, status: HistoryFtsHealStatus.Cooldown }
    }

    guard.begin()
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

          rebuildFtsIndex(tx, "history_fts_idx", DROP_FTS_TRIGGERS, CREATE_FTS_TRIGGERS)
          return { kind: "rebuilt" as const, rows }
        },
        { behavior: "immediate" },
      )

      if (outcome.kind === "deferred") {
        guard.recordSuccess(false)
        onScheduleMigration?.(db)
        return { healed: true, status: HistoryFtsHealStatus.DeferredToMigration }
      }
      if (outcome.kind === "scheduled") {
        guard.recordSuccess(false)
        onScheduleMigration?.(db)
        log.warn("history fts index recovery scheduled for background finalize", { rows: outcome.rows })
        return { healed: true, status: HistoryFtsHealStatus.ScheduledFinalize, rows: outcome.rows }
      }
      // Short post-heal cooldown prevents a rebuild storm if underlying storage keeps corrupting immediately.
      guard.recordSuccess(true)
      log.warn("history fts index recovered", { rows: outcome.rows })
      return { healed: true, status: HistoryFtsHealStatus.Rebuilt, rows: outcome.rows }
    } catch (healError) {
      guard.recordFailure()
      log.warn("history fts recovery failed", { error: String(healError) })
      return { healed: false, status: HistoryFtsHealStatus.Failed, error: healError }
    } finally {
      guard.end()
    }
  }

  return { recover, setOptions, reset: guard.reset }
}

export const getHistoryFtsRecovery = perConnectionRecovery(createHistoryFtsRecovery)

export function withHistoryFtsRecovery<T>(
  db: ReturnType<typeof Database.Client>,
  fn: () => T,
  options: HistoryFtsRecoveryOptions = {},
): T {
  return withFtsRecovery(db, fn, (client, error) => getHistoryFtsRecovery(client, options).recover(client, error).healed)
}
