import { Database } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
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
  const sqlite = new Database(path, { create: true })
  const db = drizzle({ client: sqlite })
  // Match db.node.ts: prevent Drizzle's catch-block rollback / rollback-to-savepoint from
  // masking SQLITE_CORRUPT_VTAB / SQLITE_FULL after SQLite auto-aborts a savepoint or tx.
  const internals = db as unknown as {
    session: {
      run: (query: SQL) => unknown
    }
    dialect: { sqlToQuery: (query: SQL) => { sql: string } }
  }
  const session = internals.session
  const dialect = internals.dialect
  const originalRun = session.run.bind(session)
  session.run = (query: SQL) => {
    try {
      return originalRun(query)
    } catch (err) {
      if (isBenignRollbackCleanupError(dialect.sqlToQuery(query).sql, err, sqlite.inTransaction)) {
        return undefined
      }
      throw err
    }
  }
  return db
}
