const MANUAL_TX_STATE = Symbol("mimo.sqliteManualTx")

type TrackedSqlite = {
  isTransaction?: boolean
  inTransaction?: boolean
  [MANUAL_TX_STATE]?: boolean
}

type DbWithClient = {
  $client?: TrackedSqlite
  nestedIndex?: number
}

export function collectErrorMessage(err: unknown): string {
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

export function isBenignRollbackCleanupError(sqlText: string, err: unknown, driverInTransaction: boolean | undefined): boolean {
  const normalized = sqlText.trim().toLowerCase()
  const msg = collectErrorMessage(err)
  if (normalized === "rollback") {
    return driverInTransaction !== true && /no transaction is active/i.test(msg)
  }
  if (/^rollback\s+to\s+savepoint\s+\w+$/.test(normalized)) {
    return /no such savepoint/i.test(msg)
  }
  return false
}

export function getDriverTransactionState(dbOrClient: unknown): boolean | undefined {
  if (typeof dbOrClient !== "object" || dbOrClient === null) return undefined
  const asDb = dbOrClient as DbWithClient
  const client = asDb.$client ?? (dbOrClient as TrackedSqlite)
  if (typeof client.isTransaction === "boolean") return client.isTransaction
  if (typeof client.inTransaction === "boolean") return client.inTransaction
  return undefined
}

export function setTrackedManualTransaction(client: unknown, active: boolean): void {
  if (typeof client === "object" && client !== null) {
    ;(client as TrackedSqlite)[MANUAL_TX_STATE] = active
  }
}

/**
 * Detect whether a Drizzle SQLite DB/transaction or underlying driver client is already inside
 * an active SQLite transaction across bun:sqlite (`inTransaction`), node:sqlite >= 22.16
 * (`isTransaction`), and older Node 22.5-22.15 fallback tracking (`MANUAL_TX_STATE`).
 */
export function isSqliteConnectionInTransaction(dbOrClient: unknown): boolean {
  if (typeof dbOrClient !== "object" || dbOrClient === null) return false
  const asDb = dbOrClient as DbWithClient
  if (asDb.nestedIndex !== undefined) return true
  const client = asDb.$client ?? (dbOrClient as TrackedSqlite)
  if (typeof client.isTransaction === "boolean") return client.isTransaction
  if (typeof client.inTransaction === "boolean") return client.inTransaction
  return client[MANUAL_TX_STATE] === true
}
