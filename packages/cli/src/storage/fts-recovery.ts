import { sql, type SQL } from "drizzle-orm"
import type { Client } from "./db"
import { isExternalTransactionError, isSqliteConnectionInTransaction, sqliteErrorChain } from "./sqlite-tx"

const DEFAULT_FTS_BASE_COOLDOWN_MS = 30_000
const DEFAULT_FTS_MAX_COOLDOWN_MS = 300_000
export const DEFAULT_FTS_SYNC_REBUILD_ROW_LIMIT = 20_000

const SQLITE_CORRUPT_VTAB = 267
const DRIVER_PREFIX_RE = /^(?:(?:SQLiteError|SQLITE_CORRUPT(?:_VTAB)?):\s*)+/i
const VTAB_MESSAGE_RE = /^(?:fts5:\s*(?:corrupt|checksum mismatch)|SQLITE_CORRUPT_VTAB\b)/i
const FTS_TABLE_RE = /^fts5:\s*(?:corrupt|checksum mismatch).*?\btable\s+["'`]?(\w+)/i

type Runner = { run: (query: SQL) => unknown }

export interface FtsRecoveryGuardOptions {
  now?: () => number
  baseCooldownMs?: number
  maxCooldownMs?: number
}

export enum FtsProbe {
  Skipped,
  Healthy,
  Corrupt,
  DeferredCandidate,
}

export interface FtsRecoveryTarget<TDb> {
  readonly table: string
  readonly probe: (db: TDb) => FtsProbe
  readonly recover: (db: TDb, error: unknown) => { healed: boolean }
}

function corruption(error: unknown): { table?: string; vtab: boolean } | undefined {
  let vtab = false
  let malformed = false
  for (const rec of sqliteErrorChain(error)) {
    if (rec.errcode === SQLITE_CORRUPT_VTAB || rec.errno === SQLITE_CORRUPT_VTAB || rec.code === "SQLITE_CORRUPT_VTAB") {
      vtab = true
    }
    // Drizzle includes SQL and bound values in wrapper messages. Only SQLite's own diagnostic can name an index.
    if (typeof rec.message !== "string") continue
    const prefix = DRIVER_PREFIX_RE.exec(rec.message)?.[0] ?? ""
    const message = rec.message.slice(prefix.length)
    const table = FTS_TABLE_RE.exec(message)?.[1]
    if (table) return { table: table.toLowerCase(), vtab: true }
    if (VTAB_MESSAGE_RE.test(message) || /SQLITE_CORRUPT_VTAB:/i.test(prefix)) vtab = true
    if (/^database disk image is malformed/i.test(message)) malformed = true
  }
  return vtab || malformed ? { vtab } : undefined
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

export function checkFtsIntegrity(db: Runner, table: string): FtsProbe {
  const index = sql.identifier(table)
  try {
    // rank=1 also compares the external content, including drift that preserves the row count.
    db.run(sql`INSERT INTO ${index}(${index}, rank) VALUES('integrity-check', 1)`)
    return FtsProbe.Healthy
  } catch (error) {
    return isFtsCorruptionError(error) ? FtsProbe.Corrupt : FtsProbe.Skipped
  }
}

export function recoverCorruptedFtsIndexes<TDb>(
  db: TDb,
  error: unknown,
  targets: readonly FtsRecoveryTarget<TDb>[],
): boolean {
  const failure = corruption(error)
  if (!failure || isExternalTransactionError(error) || isSqliteConnectionInTransaction(db)) return false
  if (failure.table) {
    const target = targets.find((item) => item.table === failure.table)
    return target?.recover(db, error).healed ?? false
  }

  const probes = targets.map((target) => {
    try {
      return target.probe(db)
    } catch {
      // A missing or locked table is neither confirmed healthy nor known to be corrupt.
      return FtsProbe.Skipped
    }
  })
  // Only an explicit VTAB diagnostic and positive verification of every sibling allow inference.
  const isolated = failure.vtab && probes.length > 1 && probes.filter((p) => p === FtsProbe.Healthy).length === probes.length - 1
  let healed = false
  for (const [i, target] of targets.entries()) {
    if (probes[i] !== FtsProbe.Corrupt && !(isolated && probes[i] === FtsProbe.DeferredCandidate)) continue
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
