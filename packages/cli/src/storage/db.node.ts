import { DatabaseSync } from "node:sqlite"
import { drizzle } from "drizzle-orm/node-sqlite"
import { sql, type SQL } from "drizzle-orm"

function isBenignRollbackCleanupError(sqlText: string, err: unknown, inTransaction: boolean): boolean {
  const normalized = sqlText.trim().toLowerCase()
  const msg = collectErrorMessage(err)
  if (normalized === "rollback") {
    return !inTransaction && /no transaction is active/i.test(msg)
  }
  if (/^rollback\s+to\s+savepoint\s+\w+$/.test(normalized)) {
    return /no such savepoint/i.test(msg)
  }
  return false
}

function collectErrorMessage(err: unknown): string {
  const parts: string[] = []
  const seen = new Set<unknown>()
  let cur: unknown = err
  while (cur != null && !seen.has(cur)) {
    seen.add(cur)
    if (typeof cur === "object") {
      const rec = cur as { message?: unknown; cause?: unknown }
      if (typeof rec.message === "string") parts.push(rec.message)
      cur = rec.cause
      continue
    }
    if (typeof cur === "string") parts.push(cur)
    break
  }
  return parts.join(" ")
}

function isDatabaseInTransaction(sqlite: DatabaseSync): boolean {
  // @types/node@22.13.9 does not declare DatabaseSync.isTransaction yet (added in Node 22.16/24).
  const candidate = sqlite as DatabaseSync & { isTransaction?: boolean }
  return candidate.isTransaction === true
}

export function init(path: string) {
  const sqlite = new DatabaseSync(path)
  const db = drizzle({ client: sqlite })
  // Two Drizzle node-sqlite safeguards:
  // 1) When an outer manual SQLite transaction (e.g. JsonMigration's `BEGIN TRANSACTION`) is
  //    already active on the connection, Drizzle's NodeSQLiteSession.transaction emits a bare
  //    `begin` and fails with "cannot start a transaction within a transaction" (whereas
  //    bun-sqlite downgrades to a savepoint). Downgrade to a savepoint here as well.
  // 2) Drizzle's catch blocks run unguarded `rollback` / `rollback to savepoint`. When COMMIT
  //    or RELEASE SAVEPOINT fails with an error SQLite auto-aborts (e.g. SQLITE_CORRUPT_VTAB),
  //    ignore only the specific "no transaction is active" / "no such savepoint" cleanup noise
  //    so callers receive the real underlying SQLite error.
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
  let savepointSeq = 0
  let originalRun: ((query: SQL) => unknown) | undefined

  const withRollbackGuard = <T>(fn: () => T): T => {
    if (guardDepth === 0) {
      originalRun = session.run
      const baseRun = originalRun
      session.run = (query: SQL) => {
        try {
          return baseRun.call(session, query)
        } catch (err) {
          if (isBenignRollbackCleanupError(dialect.sqlToQuery(query).sql, err, isDatabaseInTransaction(sqlite))) {
            return undefined
          }
          throw err
        }
      }
    }
    guardDepth++
    try {
      return fn()
    } finally {
      guardDepth--
      if (guardDepth === 0 && originalRun) {
        session.run = originalRun
        originalRun = undefined
      }
    }
  }

  session.transaction = (transaction, config = {}) =>
    withRollbackGuard(() => {
      if (!isDatabaseInTransaction(sqlite)) {
        return rawTransaction(transaction, config)
      }
      const sp = `mimo_sp_${++savepointSeq}`
      session.run(sql.raw(`savepoint ${sp}`))
      try {
        const result = transaction(db)
        session.run(sql.raw(`release savepoint ${sp}`))
        return result
      } catch (err) {
        session.run(sql.raw(`rollback to savepoint ${sp}`))
        throw err
      }
    })
  return db
}
