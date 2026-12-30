import { type SQLiteBunDatabase } from "drizzle-orm/bun-sqlite"
import { type SQLiteTransaction } from "drizzle-orm/sqlite-core"
export * from "drizzle-orm"
import { LocalContext } from "../util"
import { lazy } from "../util/lazy"
import { Global } from "../global"
import { Log } from "../util"
import { NamedError } from "@mimo-ai/shared/util/error"
import { assertTestDatabaseIsolation } from "@mimo-ai/shared/test-isolation"
import z from "zod"
import path from "path"
import { readFileSync, readdirSync, existsSync } from "fs"
import { Flag } from "../flag/flag"
import { InstallationChannel } from "../installation/version"
import { InstanceState } from "@/effect"
import { iife } from "@/util/iife"
import { init } from "#db"
import { startIndexMigration, stopIndexMigration } from "../history/migration"
import { migrateReplaySafe } from "./migrate-replay-safe"
import { startMemoryIndexMigration, stopMemoryIndexMigration } from "../memory/migration"
import { startAttachmentBlobMigration, stopAttachmentBlobMigration } from "../session/attachment-blob-migration"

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
  assertTestDatabaseIsolation(Path)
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
    if (Flag.MIMOCODE_ENABLE_MEMORY) startMemoryIndexMigration(db)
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

export function close(options?: { suspend?: boolean }) {
  if (Client.isLoaded()) {
    runBeforeCloseHooks()
  }
  if (options?.suspend) {
    suspended = true
  }
  if (!Client.isLoaded()) return
  const db = Client()
  stopMemoryIndexMigration(db)
  stopIndexMigration(db)
  stopAttachmentBlobMigration(db)
  try {
    const stmt = db.$client.prepare("PRAGMA wal_checkpoint(PASSIVE)")
    try {
      stmt.get()
    } finally {
      ;(stmt as { finalize?: () => void }).finalize?.()
    }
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
    stopMemoryIndexMigration(db)
    stopIndexMigration(db)
    stopAttachmentBlobMigration(db)
    const stmt = db.$client.prepare("PRAGMA wal_checkpoint(TRUNCATE)")
    let checkpoint: { busy?: number } | undefined
    try {
      checkpoint = stmt.get() as { busy?: number } | undefined
    } finally {
      ;(stmt as { finalize?: () => void }).finalize?.()
    }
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

const ctx = LocalContext.create<{
  tx: TxOrDb
  effects: (() => void | Promise<void>)[]
}>("database")

export function use<T>(callback: (trx: TxOrDb) => T): T {
  if (suspended) throw new DatabaseSuspendedError()
  try {
    return callback(ctx.use().tx)
  } catch (err) {
    if (err instanceof LocalContext.NotFound) {
      const effects: (() => void | Promise<void>)[] = []
      const result = ctx.provide({ effects, tx: Client() }, () => callback(Client()))
      for (const effect of effects) effect()
      return result
    }
    throw err
  }
}

export function effect(fn: () => any | Promise<any>) {
  const bound = InstanceState.bind(fn)
  try {
    ctx.use().effects.push(bound)
  } catch {
    bound()
  }
}

type NotPromise<T> = T extends Promise<any> ? never : T

/**
 * Runs `callback` in a transaction, joining the caller's transaction when one is open.
 *
 * The default is BEGIN IMMEDIATE. Several mimo processes share one WAL database,
 * and SQLite consults the busy handler only when a connection holds no read
 * snapshot. A deferred transaction that reads before it writes therefore fails
 * its write upgrade with SQLITE_BUSY at once whenever another process is writing,
 * whatever busy_timeout says. Taking the write lock at BEGIN puts the wait inside
 * the busy handler. Pass `behavior: "deferred"` only for transactions that never write.
 */
export function transaction<T>(
  callback: (tx: TxOrDb) => NotPromise<T>,
  options?: {
    behavior?: "deferred" | "immediate" | "exclusive"
  },
): NotPromise<T> {
  if (suspended) throw new DatabaseSuspendedError()
  try {
    return callback(ctx.use().tx)
  } catch (err) {
    if (err instanceof LocalContext.NotFound) {
      const effects: (() => void | Promise<void>)[] = []
      const txCallback = InstanceState.bind((tx: TxOrDb) => ctx.provide({ tx, effects }, () => callback(tx)))
      const result = Client().transaction(txCallback, { behavior: options?.behavior ?? "immediate" })
      for (const effect of effects) effect()
      return result as NotPromise<T>
    }
    throw err
  }
}
