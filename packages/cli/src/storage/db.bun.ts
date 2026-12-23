import { Database } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
import type { SQL } from "drizzle-orm"
import { enterJsTransaction, isBenignRollbackCleanupError, leaveJsTransaction } from "./sqlite-tx"

export function init(path: string) {
  const sqlite = new Database(path, { create: true })
  const db = drizzle({ client: sqlite })
  // Match db.node.ts: scope rollback-cleanup protection to active transactions so Drizzle's
  // catch-block rollback / rollback-to-savepoint cannot mask SQLITE_CORRUPT_VTAB / SQLITE_FULL
  // after SQLite auto-aborts a savepoint or transaction.
  const internals = db as unknown as {
    session: {
      transaction: <T>(fn: (tx: unknown) => T, config?: { behavior?: string }) => T
      run: (query: SQL) => unknown
    }
    dialect: { sqlToQuery: (query: SQL) => { sql: string } }
  }
  const session = internals.session
  const dialect = internals.dialect
  const rawTransaction = session.transaction.bind(session)
  let guardDepth = 0
  let originalRun: ((query: SQL) => unknown) | undefined

  session.transaction = (transaction, config = {}) => {
    if (guardDepth === 0) {
      originalRun = session.run
      const baseRun = originalRun
      session.run = (query: SQL) => {
        try {
          return baseRun.call(session, query)
        } catch (err) {
          if (isBenignRollbackCleanupError(dialect.sqlToQuery(query).sql, err, sqlite.inTransaction)) {
            return undefined
          }
          throw err
        }
      }
    }
    guardDepth++
    enterJsTransaction(sqlite)
    try {
      return rawTransaction(transaction, config)
    } finally {
      leaveJsTransaction(sqlite)
      guardDepth--
      if (guardDepth === 0 && originalRun) {
        session.run = originalRun
        originalRun = undefined
      }
    }
  }
  return db
}
