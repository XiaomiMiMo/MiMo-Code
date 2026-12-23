const MANUAL_TX_STATE = Symbol("mimo.sqliteManualTx")
const JS_TX_DEPTH = Symbol("mimo.sqliteJsTxDepth")
const externalTransactionErrors = new WeakSet<object>()

export function markExternalTransactionError(error: unknown): void {
  if (typeof error === "object" && error !== null) externalTransactionErrors.add(error)
}

export function* sqliteErrorChain(error: unknown) {
  const seen = new Set<unknown>()
  while (error != null && !seen.has(error)) {
    if (typeof error !== "object" && typeof error !== "string") break
    seen.add(error)
    const entry = (typeof error === "string" ? { message: error } : error) as {
      message?: unknown
      code?: unknown
      errcode?: unknown
      errno?: unknown
      cause?: unknown
    }
    yield entry
    error = entry.cause
  }
}

export function isExternalTransactionError(error: unknown): boolean {
  for (const entry of sqliteErrorChain(error)) {
    if (externalTransactionErrors.has(entry)) return true
  }
  return false
}

type TrackedSqlite = {
  isTransaction?: boolean
  inTransaction?: boolean
  [MANUAL_TX_STATE]?: boolean
  [JS_TX_DEPTH]?: number
}

type DbWithClient = {
  $client?: TrackedSqlite
  nestedIndex?: number
}

export function collectErrorMessage(err: unknown): string {
  const parts: string[] = []
  for (const entry of sqliteErrorChain(err)) {
    if (typeof entry.message === "string") parts.push(entry.message)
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

export function enterJsTransaction(client: unknown): void {
  if (typeof client === "object" && client !== null) {
    const tracked = client as TrackedSqlite
    tracked[JS_TX_DEPTH] = (tracked[JS_TX_DEPTH] ?? 0) + 1
  }
}

export function leaveJsTransaction(client: unknown): void {
  if (typeof client === "object" && client !== null) {
    const tracked = client as TrackedSqlite
    tracked[JS_TX_DEPTH] = Math.max(0, (tracked[JS_TX_DEPTH] ?? 0) - 1)
  }
}

/**
 * Detect whether a Drizzle SQLite DB/transaction or underlying driver client is already inside
 * an active SQLite transaction across JS transaction frames (including after a mid-transaction
 * SQLite auto-abort before the outermost frame exits), bun:sqlite (`inTransaction`),
 * node:sqlite >= 22.16 (`isTransaction`), and older Node 22.5-22.15 fallback tracking (`MANUAL_TX_STATE`).
 */
export function isSqliteConnectionInTransaction(dbOrClient: unknown): boolean {
  if (typeof dbOrClient !== "object" || dbOrClient === null) return false
  const asDb = dbOrClient as DbWithClient
  if (asDb.nestedIndex !== undefined) return true
  const client = asDb.$client ?? (dbOrClient as TrackedSqlite)
  if ((client[JS_TX_DEPTH] ?? 0) > 0) return true
  if (typeof client.isTransaction === "boolean") return client.isTransaction
  if (typeof client.inTransaction === "boolean") return client.inTransaction
  return client[MANUAL_TX_STATE] === true
}
