import { DatabaseSync } from "node:sqlite"
import { drizzle } from "drizzle-orm/node-sqlite"
import type { SQL } from "drizzle-orm"

function isBenignRollbackCleanupError(sqlText: string, err: unknown, inTransaction: boolean): boolean {
  const normalized = sqlText.trim().toLowerCase()
  const msg = collectErrorMessage(err)
  if (normalized === "rollback") {
    return !inTransaction || /no transaction is active/i.test(msg)
  }
  if (/^rollback\s+to\s+savepoint\s+\w+$/.test(normalized)) {
    return !inTransaction || /no such savepoint/i.test(msg)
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

export function init(path: string) {
  const sqlite = new DatabaseSync(path)
  const db = drizzle({ client: sqlite })
  // Drizzle's NodeSQLiteSession/NodeSQLiteTransaction run unguarded `rollback` /
  // `rollback to savepoint` in their catch blocks. When COMMIT or RELEASE SAVEPOINT fails
  // with an error that SQLite auto-aborts (e.g. FTS5 SQLITE_CORRUPT_VTAB or SQLITE_FULL),
  // SQLite has already popped the savepoint or rolled back the transaction; Drizzle's cleanup
  // query then throws "no transaction is active" or "no such savepoint" and masks the original
  // error needed by callers such as History FTS self-healing.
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
  session.transaction = (transaction, config = {}) => {
    if (sqlite.isTransaction) return rawTransaction(transaction, config)
    const originalRun = session.run
    session.run = (query: SQL) => {
      try {
        return originalRun.call(session, query)
      } catch (err) {
        if (isBenignRollbackCleanupError(dialect.sqlToQuery(query).sql, err, sqlite.isTransaction)) {
          return undefined
        }
        throw err
      }
    }
    try {
      return rawTransaction(transaction, config)
    } finally {
      session.run = originalRun
    }
  }
  return db
}
