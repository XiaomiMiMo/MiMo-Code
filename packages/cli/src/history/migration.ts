import { eq } from "drizzle-orm"
import type { Database } from "../storage"
import { HistoryIndexMigrationTable as State } from "./fts.sql"
import { Log } from "../util"
import { dropFtsTriggers, migrateIndexBatch, MIGRATION_VERSION } from "./migration-batch"

export { migrateIndexBatch, MIGRATION_VERSION }

const log = Log.create({ service: "history.migration" })
const jobs = new WeakMap<ReturnType<typeof Database.Client>, { abort: AbortController; timer?: ReturnType<typeof setTimeout> }>()

/** 快速退避次数；之后改慢速重试，**不**永久放弃（进程活着就该能续跑）。 */
const QUICK_ATTEMPTS = 5
/** 快速退避用尽后的固定重试间隔。 */
const SLOW_RETRY_MS = 120_000

export function startIndexMigration(
  db: ReturnType<typeof Database.Client>,
  deps: { migrate?: (db: ReturnType<typeof Database.Client>) => boolean } = {},
) {
  const migrate = deps.migrate ?? migrateIndexBatch
  if (jobs.has(db)) return
  const abort = new AbortController()
  const entry: { abort: AbortController; timer?: ReturnType<typeof setTimeout> } = { abort }
  jobs.set(db, entry)
  try {
    const state = db.select().from(State).where(eq(State.version, MIGRATION_VERSION)).get()
    if (state?.phase === "done") {
      jobs.delete(db)
      return
    }
    if (state && state.fts_end > 0) {
      // Drop triggers before returning from DB init when pre-existing unindexed rows exist
      // so deletes during the 1s startup delay cannot fire external-content 'delete' on empty FTS5.
      dropFtsTriggers(db)
    }
  } catch (error) {
    log.warn("index migration unavailable", { error: String(error) })
    jobs.delete(db)
    return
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
  schedule(() => run(0), 1000)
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
