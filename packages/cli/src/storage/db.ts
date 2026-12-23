import { type SQLiteBunDatabase } from "drizzle-orm/bun-sqlite"
import { type SQLiteTransaction } from "drizzle-orm/sqlite-core"
export * from "drizzle-orm"
import { LocalContext } from "../util"
import { lazy } from "../util/lazy"
import { Global } from "../global"
import { Log } from "../util"
import { NamedError } from "@mimo-ai/shared/util/error"
import z from "zod"
import path from "path"
import { readFileSync, readdirSync, existsSync } from "fs"
import { Flag } from "../flag/flag"
import { InstallationChannel } from "../installation/version"
import { InstanceState } from "@/effect"
import { iife } from "@/util/iife"
import { init } from "#db"
import { startIndexMigration, stopIndexMigration } from "../history/migration"
import { getHistoryFtsRecovery, HistoryFtsHealStatus } from "../history/recovery"
import { migrateReplaySafe } from "./migrate-replay-safe"
import { startMemoryIndexMigration, stopMemoryIndexMigration } from "../memory/migration"
import { getMemoryFtsRecovery } from "../memory/recovery"
import { startAttachmentBlobMigration, stopAttachmentBlobMigration } from "../session/attachment-blob-migration"
import { recoverCorruptedFtsIndexes, withFtsRecovery, type FtsRecoveryTarget } from "./fts-recovery"
import { getDriverTransactionState } from "./sqlite-tx"

declare const MIMOCODE_MIGRATIONS: { sql: string; timestamp: number; name: string }[] | undefined

export const NotFoundError = NamedError.create(
  "NotFoundError",
  z.object({
    message: z.string(),
  }),
)

const log = Log.create({ service: "db" })

export function getChannelPath() {
  if (["latest", "beta", "prod"].includes(InstallationChannel) || Flag.MIMOCODE_DISABLE_CHANNEL_DB)
    return path.join(Global.Path.data, "mimocode.db")
  const safe = InstallationChannel.replace(/[^a-zA-Z0-9._-]/g, "-")
  return path.join(Global.Path.data, `mimocode-${safe}.db`)
}

export const Path = iife(() => {
  if (Flag.MIMOCODE_DB) {
    if (Flag.MIMOCODE_DB === ":memory:" || path.isAbsolute(Flag.MIMOCODE_DB)) return Flag.MIMOCODE_DB
    return path.join(Global.Path.data, Flag.MIMOCODE_DB)
  }
  return getChannelPath()
})

export type Transaction = SQLiteTransaction<"sync", void>

type Client = SQLiteBunDatabase

type Journal = { sql: string; timestamp: number; name: string }[]

function time(tag: string) {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(tag)
  if (!match) return 0
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  )
}

function migrations(dir: string): Journal {
  const dirs = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)

  const sql = dirs
    .map((name) => {
      const file = path.join(dir, name, "migration.sql")
      if (!existsSync(file)) return
      return {
        sql: readFileSync(file, "utf-8"),
        timestamp: time(name),
        name,
      }
    })
    .filter(Boolean) as Journal

  return sql.sort((a, b) => a.timestamp - b.timestamp)
}

export class DatabaseSuspendedError extends Error {
  constructor() {
    super("Database is suspended")
    this.name = "DatabaseSuspendedError"
  }
}

let suspended = false

export const Client = lazy(() => {
  if (suspended) throw new DatabaseSuspendedError()
  log.info("opening database", { path: Path })

  const db = init(Path)

  // The WAL pragma itself takes a lock. Install the busy handler first so
  // simultaneous engine connections do not fail before reaching title CAS.
  db.run("PRAGMA busy_timeout = 5000")
  db.run("PRAGMA journal_mode = WAL")
  db.run("PRAGMA synchronous = NORMAL")
  db.run("PRAGMA cache_size = -64000")
  db.run("PRAGMA foreign_keys = ON")
  db.run("PRAGMA wal_checkpoint(PASSIVE)")

  // Schema = sum of migration/*.sql. The runner only treats ALTER ADD/DROP
  // and CREATE INDEX replay-safe no-ops as already-applied on a desynced journal.
  const entries =
    typeof MIMOCODE_MIGRATIONS !== "undefined"
      ? MIMOCODE_MIGRATIONS
      : migrations(path.join(import.meta.dirname, "../../migration"))
  if (entries.length > 0) {
    log.info("applying migrations", {
      count: entries.length,
      mode: typeof MIMOCODE_MIGRATIONS !== "undefined" ? "bundled" : "dev",
    })
    if (Flag.MIMOCODE_SKIP_MIGRATIONS) {
      for (const item of entries) {
        item.sql = "select 1;"
      }
    }
    migrateReplaySafe(db, entries)
  }
  if (!Flag.MIMOCODE_SKIP_MIGRATIONS) {
    startMemoryIndexMigration(db)
    startIndexMigration(db)
    startAttachmentBlobMigration(db)
  }
  return db
})

const beforeCloseHooks = new Set<() => void>()
const resumeHooks = new Set<() => void>()

export function onBeforeClose(fn: () => void): () => void {
  beforeCloseHooks.add(fn)
  return () => {
    beforeCloseHooks.delete(fn)
  }
}

export function onResume(fn: () => void): () => void {
  resumeHooks.add(fn)
  return () => {
    resumeHooks.delete(fn)
  }
}

function runBeforeCloseHooks() {
  for (const fn of Array.from(beforeCloseHooks)) {
    try {
      fn()
    } catch (error) {
      log.warn("before-close hook failed", { error: String(error) })
    }
  }
}

function runResumeHooks() {
  for (const fn of Array.from(resumeHooks)) {
    try {
      fn()
    } catch (error) {
      log.warn("resume hook failed", { error: String(error) })
    }
  }
}

type LoadedClient = ReturnType<typeof Client>

const changeCount = lazy(() => Client().$client.prepare<{ n: number }, []>("SELECT total_changes() AS n"))

function releaseClientResources(db: LoadedClient) {
  stopMemoryIndexMigration(db)
  stopIndexMigration(db)
  stopAttachmentBlobMigration(db)
  if (changeCount.isLoaded()) {
    changeCount().finalize?.()
    changeCount.reset()
  }
}

function checkpointWal(db: LoadedClient, mode: "PASSIVE" | "TRUNCATE") {
  const stmt = db.$client.prepare<{ busy: number }, []>(`PRAGMA wal_checkpoint(${mode})`)
  try {
    return stmt.get()
  } finally {
    stmt.finalize?.()
  }
}

export function close(options?: { suspend?: boolean }) {
  if (Client.isLoaded()) {
    runBeforeCloseHooks()
  }
  if (options?.suspend) {
    suspended = true
  }
  if (!Client.isLoaded()) return
  const db = Client()
  releaseClientResources(db)
  try {
    checkpointWal(db, "PASSIVE")
  } catch (error) {
    log.warn("wal checkpoint on close failed", { error: String(error) })
  }
  db.$client.close()
  Client.reset()
}

/**
 * Stop background index migrations, flush WAL back to the main DB file, close the active
 * SQLite handle, and arm a re-open fence until `resume()` is called.
 */
export function suspend(): { closed: boolean } {
  if (Client.isLoaded()) runBeforeCloseHooks()
  suspended = true
  if (!Client.isLoaded()) return { closed: false }
  const db = Client()
  try {
    releaseClientResources(db)
    const checkpoint = checkpointWal(db, "TRUNCATE")
    if (checkpoint && typeof checkpoint.busy === "number" && checkpoint.busy !== 0) {
      throw new Error(`sqlite wal_checkpoint busy (${checkpoint.busy})`)
    }
    db.$client.close()
    Client.reset()
    return { closed: true }
  } catch (err) {
    suspended = false
    throw err
  }
}

export function resume(): void {
  const wasSuspended = suspended
  suspended = false
  if (wasSuspended) runResumeHooks()
}

export function isSuspended(): boolean {
  return suspended
}

export type TxOrDb = Transaction | Client

type DbContext = {
  tx: TxOrDb
  effects: (() => unknown)[]
  autocommit?: { before: number | undefined; startedTransaction: boolean }
}
type TransactionOptions = { behavior?: "deferred" | "immediate" | "exclusive" }

const ctx = LocalContext.create<DbContext>("database")
const ftsRecoveryTargets: readonly FtsRecoveryTarget<LoadedClient>[] = [
  {
    table: "history_fts_idx",
    canProbe: (db) => getHistoryFtsRecovery(db).canProbe(db),
    recover(db, error) {
      const result = getHistoryFtsRecovery(db, { onScheduleMigration: startIndexMigration }).recover(db, error)
      if (result.status === HistoryFtsHealStatus.Failed) {
        log.warn("history fts recovery failed", { error: String(result.error) })
      } else if ("rows" in result) {
        log.warn("history fts recovery", { status: HistoryFtsHealStatus[result.status], rows: result.rows })
      }
      return result
    },
  },
  {
    table: "memory_fts_idx",
    canProbe: (db) => getMemoryFtsRecovery(db).canProbe(db),
    recover: (db, error) => getMemoryFtsRecovery(db).recover(db, error),
  },
]

function currentContext() {
  try {
    return ctx.use()
  } catch (error) {
    if (error instanceof LocalContext.NotFound) return undefined
    throw error
  }
}

function run<T>(callback: (tx: TxOrDb) => T, options?: TransactionOptions): T {
  if (suspended) throw new DatabaseSuspendedError()
  const current = currentContext()
  if (current) {
    if (!options || !current.autocommit) return callback(current.tx)
    // A transaction inside use() owns its lock mode, retry and commit. Never replay it from the caller.
    current.autocommit.startedTransaction = true
  }

  const db = Client()
  const autocommit = options ? undefined : {
    before: getDriverTransactionState(db) === false ? changeCount().get()?.n : undefined,
    startedTransaction: false,
  }
  const invoke = (tx: TxOrDb) => {
    const effects: DbContext["effects"] = []
    const result = ctx.provide({ tx, effects, autocommit }, () => callback(tx))
    return { result, effects }
  }
  const attempt = () => options ? db.transaction(InstanceState.bind(invoke), options) : invoke(db)
  const { result, effects } = withFtsRecovery(db, attempt, (client, error) => {
    // total_changes() is connection-local and does not pin a WAL snapshot. If prior writes are
    // possible, or the driver cannot prove autocommit, preserve the original failure instead.
    if (!Client.isLoaded() || Client() !== client) return false
    if (autocommit) {
      if (autocommit.startedTransaction || autocommit.before == null) return false
      if (autocommit.before !== changeCount().get()?.n) return false
    }
    return recoverCorruptedFtsIndexes(client, error, ftsRecoveryTargets)
  })
  for (const effect of effects) void effect()
  return result
}

type NotPromise<T> = T extends Promise<unknown> ? never : T

/** Autocommit reads or a single write. Use transaction() for multi-statement writes and effect() for side effects. */
export function use<T>(callback: (trx: TxOrDb) => NotPromise<T>): NotPromise<T> {
  return run(callback)
}

export function effect(fn: () => unknown) {
  const bound = InstanceState.bind(fn)
  const current = currentContext()
  if (current) current.effects.push(bound)
  else void bound()
}

export function transaction<T>(
  callback: (tx: TxOrDb) => NotPromise<T>,
  options: TransactionOptions = {},
): NotPromise<T> {
  return run(callback, options)
}
