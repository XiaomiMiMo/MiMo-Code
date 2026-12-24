import { eq } from "drizzle-orm"
import type { Database } from "../storage"
import { HistoryIndexMigrationTable as State } from "./fts.sql"
import { Log } from "../util"
import {
  dropFtsTriggers,
  isEmptyFreshCleanState,
  migrateIndexBatch,
  MIGRATION_VERSION,
  tryCompleteFreshMigration,
} from "./migration-batch"

export { migrateIndexBatch, MIGRATION_VERSION }

const log = Log.create({ service: "history.migration" })
const jobs = new WeakMap<ReturnType<typeof Database.Client>, { abort: AbortController; timer?: ReturnType<typeof setTimeout> }>()

/** 快速退避次数；之后改慢速重试，**不**永久放弃（进程活着就该能续跑）。 */
const QUICK_ATTEMPTS = 5
/** 快速退避用尽后的固定重试间隔。 */
const SLOW_RETRY_MS = 120_000

function isMissingMigrationSchema(error: unknown): boolean {
  const seen = new Set<unknown>()
  let cur: unknown = error
  while (cur != null && !seen.has(cur)) {
    seen.add(cur)
    if (typeof cur === "object") {
      const rec = cur as { message?: unknown; cause?: unknown }
      if (typeof rec.message === "string" && /no such table/i.test(rec.message)) return true
      cur = rec.cause
      continue
    }
    if (typeof cur === "string" && /no such table/i.test(cur)) return true
    break
  }
  return false
}

export function startIndexMigration(
  db: ReturnType<typeof Database.Client>,
  deps: {
    migrate?: (db: ReturnType<typeof Database.Client>) => boolean
    dropTriggers?: (db: ReturnType<typeof Database.Client>) => void
    completeFresh?: (db: ReturnType<typeof Database.Client>) => { done: boolean; state: typeof State.$inferSelect | undefined }
  } = {},
) {
  const migrate = deps.migrate ?? migrateIndexBatch
  const dropTriggers = deps.dropTriggers ?? dropFtsTriggers
  const completeFresh = deps.completeFresh ?? tryCompleteFreshMigration
  if (jobs.has(db)) return
  const abort = new AbortController()
  const entry: { abort: AbortController; timer?: ReturnType<typeof setTimeout> } = { abort }
  jobs.set(db, entry)

  let initialStateError = false
  try {
    let state = db.select().from(State).where(eq(State.version, MIGRATION_VERSION)).get()
    if (state?.phase === "done") {
      jobs.delete(db)
      return
    }
    if (isEmptyFreshCleanState(state)) {
      // Fresh database: complete synchronously only when still empty-clean AND all 3 FTS triggers
      // exist under the IMMEDIATE lock. If another connection advanced state or recovery already
      // dropped triggers, refresh `state` and fall through to the normal background migration loop.
      try {
        const result = completeFresh(db)
        if (result.done) {
          jobs.delete(db)
          return
        }
        state = result.state
      } catch (markError) {
        initialStateError = true
        log.warn("deferred fresh migration completion due to lock/error", { error: String(markError) })
      }
    }
    if (state && state.fts_end > 0) {
      // Drop triggers before returning from DB init when pre-existing unindexed rows exist
      // so deletes during the 1s startup delay cannot fire external-content 'delete' on empty FTS5.
      // If SQLite is momentarily busy, do NOT abandon the migration — let the retry loop below handle it.
      try {
        dropTriggers(db)
      } catch (dropError) {
        log.warn("deferred startup trigger drop due to lock/error", { error: String(dropError) })
      }
    }
  } catch (error) {
    if (isMissingMigrationSchema(error)) {
      log.warn("index migration unavailable", { error: String(error) })
      jobs.delete(db)
      return
    }
    initialStateError = true
    log.warn("index migration startup check busy, scheduling retry", { error: String(error) })
  }
  const clearJob = () => {
    if (jobs.get(db) === entry) jobs.delete(db)
  }
  const schedule = (fn: () => void, delay: number) => {
    if (abort.signal.aborted) return
    entry.timer = setTimeout(fn, delay)
    entry.timer.unref()
  }
  const run = (attempt = 0) => {
    entry.timer = undefined
    if (abort.signal.aborted) {
      clearJob()
      return
    }
    const started = performance.now()
    try {
      // Target <=5% duty cycle for this migration, including transaction commit.
      // A synchronous row/commit cannot be preempted; compensate with a longer rest.
      if (migrate(db)) {
        const elapsed = performance.now() - started
        schedule(() => run(0), Math.max(100, Math.ceil(elapsed * 19)))
        return
      }
      clearJob()
    } catch (error) {
      if (isMissingMigrationSchema(error)) {
        log.warn("index migration unavailable", { error: String(error) })
        clearJob()
        return
      }
      log.warn("index migration paused", { error: String(error), attempt })
      if (abort.signal.aborted) {
        clearJob()
        return
      }
      if (attempt < QUICK_ATTEMPTS) {
        schedule(() => run(attempt + 1), Math.min(30_000, 1000 * 2 ** attempt))
        return
      }
      // 慢速续试：清 job 会让「索引整理中」卡死到下次进程启动。
      schedule(() => run(QUICK_ATTEMPTS), SLOW_RETRY_MS)
    }
  }
  schedule(() => run(initialStateError ? 1 : 0), 1000)
}

export function stopIndexMigration(db: ReturnType<typeof Database.Client>) {
  const entry = jobs.get(db)
  if (!entry) return
  entry.abort.abort()
  if (entry.timer !== undefined) {
    clearTimeout(entry.timer)
    entry.timer = undefined
  }
  jobs.delete(db)
}
