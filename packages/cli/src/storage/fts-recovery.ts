import { sql, type SQL } from "drizzle-orm"
import type { Client } from "./db"
import { isExternalTransactionError, isSqliteConnectionInTransaction } from "./sqlite-tx"

const DEFAULT_FTS_BASE_COOLDOWN_MS = 30_000
const DEFAULT_FTS_MAX_COOLDOWN_MS = 300_000
export const DEFAULT_FTS_SYNC_REBUILD_ROW_LIMIT = 20_000

const SQLITE_CORRUPT_VTAB = 267
const DRIVER_PREFIX_RE = /^(?:SQLiteError|SQLITE_CORRUPT(?:_VTAB)?):\s*/i
const CORRUPT_MESSAGE_RE = /^(?:fts5:\s*(?:corrupt|checksum mismatch)|SQLITE_CORRUPT_VTAB\b|database disk image is malformed)/i
const FTS_TABLE_RE = /^fts5:\s*(?:corrupt|checksum mismatch).*?\btable\s+["'`]?(\w+)/i

type Runner = { run: (query: SQL) => unknown }

export interface FtsRecoveryGuardOptions {
  now?: () => number
  baseCooldownMs?: number
  maxCooldownMs?: number
}

export interface FtsRecoveryTarget<TDb> {
  readonly table: string
  readonly canProbe: (db: TDb) => boolean
  readonly recover: (db: TDb, error: unknown) => { healed: boolean }
}

function corruption(error: unknown): { table?: string } | undefined {
  const seen = new Set<unknown>()
  let matched = false
  let cur = error
  while (cur != null && !seen.has(cur)) {
    seen.add(cur)
    if (typeof cur !== "object" && typeof cur !== "string") break
    const rec = (typeof cur === "string" ? { message: cur } : cur) as {
      errcode?: unknown
      code?: unknown
      errno?: unknown
      message?: unknown
      cause?: unknown
    }
    if (rec.errcode === SQLITE_CORRUPT_VTAB || rec.errno === SQLITE_CORRUPT_VTAB || rec.code === "SQLITE_CORRUPT_VTAB") {
      matched = true
    }
    // Drizzle includes SQL and bound values in wrapper messages. Only SQLite's own diagnostic can name an index.
    if (typeof rec.message === "string") {
      const message = rec.message.replace(DRIVER_PREFIX_RE, "")
      const table = FTS_TABLE_RE.exec(message)?.[1]
      if (table) return { table: table.toLowerCase() }
      if (CORRUPT_MESSAGE_RE.test(message) || /^SQLITE_CORRUPT_VTAB:/i.test(rec.message)) matched = true
    }
    cur = rec.cause
  }
  return matched ? {} : undefined
}

export function isFtsCorruptionError(error: unknown): boolean {
  return corruption(error) !== undefined
}

export function perConnectionRecovery<Options, Recovery extends { setOptions: (options: Options) => void }>(
  create: (options?: Options) => Recovery,
) {
  const instances = new WeakMap<ReturnType<typeof Client>, Recovery>()
  return (db: ReturnType<typeof Client>, options?: Options) => {
    let instance = instances.get(db)
    if (!instance) {
      instance = create(options)
      instances.set(db, instance)
    } else if (options) {
      instance.setOptions(options)
    }
    return instance
  }
}

/**
 * Shared single-flight + exponential-cooldown state machine for FTS5 self-healing.
 */
export function createFtsRecoveryGuard(options: FtsRecoveryGuardOptions = {}) {
  const now = options.now ?? Date.now
  const baseCooldownMs = options.baseCooldownMs ?? DEFAULT_FTS_BASE_COOLDOWN_MS
  const maxCooldownMs = options.maxCooldownMs ?? DEFAULT_FTS_MAX_COOLDOWN_MS

  let inFlight = false
  let failures = 0
  let nextAllowedAt = 0

  return {
    isInFlight: () => inFlight,
    isInCooldown: () => now() < nextAllowedAt,
    begin() {
      inFlight = true
    },
    end() {
      inFlight = false
    },
    recordSuccess(armCooldown: boolean) {
      failures = 0
      if (armCooldown) {
        nextAllowedAt = now() + baseCooldownMs
      }
    },
    armBaseCooldown() {
      nextAllowedAt = now() + baseCooldownMs
    },
    recordFailure() {
      failures++
      const delay = Math.min(maxCooldownMs, baseCooldownMs * 2 ** (failures - 1))
      nextAllowedAt = now() + delay
    },
    reset: () => {
      inFlight = false
      failures = 0
      nextAllowedAt = 0
    },
  }
}

export function rebuildFtsIndex(tx: Runner, table: string, drop: readonly string[], create: readonly string[]) {
  const index = sql.identifier(table)
  for (const statement of drop) tx.run(sql.raw(statement))
  tx.run(sql`INSERT INTO ${index}(${index}) VALUES('rebuild')`)
  for (const statement of create) tx.run(sql.raw(statement))
}

export function isFtsVirtualTableCorrupt(db: Runner, table: string): boolean {
  const index = sql.identifier(table)
  try {
    // rank=1 also compares the external content, including drift that preserves the row count.
    db.run(sql`INSERT INTO ${index}(${index}, rank) VALUES('integrity-check', 1)`)
    return false
  } catch (error) {
    return isFtsCorruptionError(error)
  }
}

export function recoverCorruptedFtsIndexes<TDb extends Runner>(
  db: TDb,
  error: unknown,
  targets: readonly FtsRecoveryTarget<TDb>[],
): boolean {
  const failure = corruption(error)
  if (!failure || isExternalTransactionError(error) || isSqliteConnectionInTransaction(db)) return false

  let healed = false
  for (const target of targets) {
    if (failure.table) {
      if (target.table !== failure.table) continue
    } else {
      // The integrity command takes a write lock and re-tokenizes the external table.
      try {
        if (!target.canProbe(db)) continue
      } catch {
        // A busy or unreadable base table is not evidence of shadow index corruption.
        continue
      }
      if (!isFtsVirtualTableCorrupt(db, target.table)) continue
    }
    if (target.recover(db, error).healed) healed = true
  }
  return healed
}

/**
 * Run a top-level DB operation with FTS5 self-healing and one retry.
 * Rethrows immediately when already inside an active SQLite transaction so the
 * outermost transaction boundary can roll back cleanly before healing.
 */
export function withFtsRecovery<TDb, T>(
  db: TDb,
  fn: () => T,
  recover: (db: TDb, error: unknown) => boolean,
): T {
  // A manual transaction may have already auto-aborted by the time the exception is caught.
  if (isSqliteConnectionInTransaction(db)) return fn()
  try {
    return fn()
  } catch (error) {
    if (!isFtsCorruptionError(error) || isExternalTransactionError(error) || isSqliteConnectionInTransaction(db)) throw error
    if (!recover(db, error)) throw error
    return fn()
  }
}
