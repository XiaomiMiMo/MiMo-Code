import { Database } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
import type { SQL } from "drizzle-orm"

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
    try {
      return rawTransaction(transaction, config)
    } finally {
      guardDepth--
      if (guardDepth === 0 && originalRun) {
        session.run = originalRun
        originalRun = undefined
      }
    }
  }
  return db
}
