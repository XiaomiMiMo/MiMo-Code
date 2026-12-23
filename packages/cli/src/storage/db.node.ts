import { DatabaseSync } from "node:sqlite"
import { drizzle } from "drizzle-orm/node-sqlite"
import { NodeSQLiteTransaction } from "drizzle-orm/node-sqlite/session"
import { sql, type SQL } from "drizzle-orm"
import {
  collectErrorMessage,
  enterJsTransaction,
  getDriverTransactionState,
  isBenignRollbackCleanupError,
  isSqliteConnectionInTransaction,
  leaveJsTransaction,
  markExternalTransactionError,
  setTrackedManualTransaction,
} from "./sqlite-tx"

function isBeginWithinTransactionError(err: unknown): boolean {
  return /cannot start a transaction within a transaction/i.test(collectErrorMessage(err))
}

function trackManualTransactionSql(sqlite: DatabaseSync, sqlText: string): void {
  const normalized = sqlText.trim().toLowerCase()
  if (/^begin(?:\s+(?:deferred|immediate|exclusive))?(?:\s+transaction)?$/.test(normalized)) {
    setTrackedManualTransaction(sqlite, true)
    return
  }
  if (normalized === "commit" || normalized === "end" || normalized === "end transaction" || normalized === "rollback" || normalized === "rollback transaction") {
    setTrackedManualTransaction(sqlite, false)
  }
}

export function init(source: string | DatabaseSync) {
  const sqlite = typeof source === "string" ? new DatabaseSync(source) : source
  const db = drizzle({ client: sqlite })
  // Two Drizzle node-sqlite safeguards:
  // 1) When an outer manual SQLite transaction (e.g. JsonMigration's `BEGIN TRANSACTION`) is
  //    already active on the connection, Drizzle's NodeSQLiteSession.transaction emits a bare
  //    `begin` and fails with "cannot start a transaction within a transaction" (whereas
  //    bun-sqlite downgrades to a savepoint). Downgrade to a savepoint here as well, passing a
  //    real NodeSQLiteTransaction handle and releasing the savepoint after rollback to avoid leaks.
  // 2) Drizzle's catch blocks run unguarded `rollback` / `rollback to savepoint`. When COMMIT
  //    or RELEASE SAVEPOINT fails with an error SQLite auto-aborts (e.g. SQLITE_CORRUPT_VTAB),
  //    ignore only the specific "no transaction is active" / "no such savepoint" cleanup noise
  //    so callers receive the real underlying SQLite error.
  const internals = db as unknown as {
    session: {
      transaction: <T>(fn: (tx: unknown) => T, config?: { behavior?: string }) => T
      run: (query: SQL) => unknown
      relations: unknown
      schema: unknown
    }
    dialect: { sqlToQuery: (query: SQL) => { sql: string } }
  }
  const session = internals.session
  const dialect = internals.dialect
  const rawTransaction = session.transaction.bind(session)
  const baseRun = session.run.bind(session)
  let guardDepth = 0
  let savepointSeq = 0

  const inTransaction = () => guardDepth > 0 || isSqliteConnectionInTransaction(sqlite)

  // Always observe top-level BEGIN/COMMIT/ROLLBACK via session.run so Node 22.5-22.15
  // (where DatabaseSync.isTransaction is undefined) still tracks manual transactions accurately.
  session.run = (query: SQL) => {
    const sqlText = dialect.sqlToQuery(query).sql
    try {
      const result = baseRun(query)
      trackManualTransactionSql(sqlite, sqlText)
      return result
    } catch (err) {
      if (guardDepth > 0 && isBenignRollbackCleanupError(sqlText, err, getDriverTransactionState(sqlite))) {
        setTrackedManualTransaction(sqlite, false)
        return undefined
      }
      throw err
    }
  }

  const runDowngradedSavepoint = <T>(transaction: (tx: unknown) => T): T => {
    const sp = `mimo_sp_${++savepointSeq}`
    const tx = new NodeSQLiteTransaction(
      "sync",
      dialect as never,
      session as never,
      session.relations as never,
      session.schema as never,
      1,
    )
    session.run(sql.raw(`savepoint ${sp}`))
    try {
      const result = transaction(tx)
      session.run(sql.raw(`release savepoint ${sp}`))
      return result
    } catch (err) {
      try {
        session.run(sql.raw(`rollback to savepoint ${sp}`))
      } finally {
        try {
          session.run(sql.raw(`release savepoint ${sp}`))
        } catch (releaseErr) {
          if (!/no such savepoint/i.test(collectErrorMessage(releaseErr))) {
            throw releaseErr
          }
        }
      }
      throw err
    }
  }

  session.transaction = (transaction, config = {}) => {
    const alreadyActive = inTransaction()
    guardDepth++
    enterJsTransaction(sqlite)
    try {
      if (alreadyActive) {
        return runDowngradedSavepoint(transaction)
      }
      let callbackEntered = false
      try {
        return rawTransaction((tx) => {
          callbackEntered = true
          return transaction(tx)
        }, config)
      } catch (err) {
        // Fallback for Node < 22.16 when a manual transaction was opened via raw sqlite.exec("BEGIN"):
        // rawTransaction fails on `begin` before the callback runs, so downgrading to a savepoint is safe.
        // Mark the failure, not the connection: raw COMMIT/ROLLBACK bypasses session.run.
        if (!callbackEntered && isBeginWithinTransactionError(err)) {
          try {
            return runDowngradedSavepoint(transaction)
          } catch (error) {
            markExternalTransactionError(error)
            throw error
          }
        }
        throw err
      }
    } finally {
      leaveJsTransaction(sqlite)
      guardDepth--
    }
  }
  return db
}
