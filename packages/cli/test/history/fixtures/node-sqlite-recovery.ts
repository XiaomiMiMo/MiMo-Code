import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { init } from "../../../src/storage/db.node"
import { FtsProbe, recoverCorruptedFtsIndexes, withFtsRecovery } from "../../../src/storage/fts-recovery"
import { createHistoryFtsRecovery, HistoryFtsHealStatus, isHistoryFtsCorruption } from "../../../src/history/recovery"
import { upsertHistoryBody } from "../../../src/history/chunk-write"

const dbPath = process.argv[2]
if (!dbPath) throw new Error("dbPath required")

// Node 22.5–22.15 lacks the non-configurable isTransaction getter. Keep native SQLite methods bound.
const legacy = new DatabaseSync(":memory:")
const legacyDb = init(
  new Proxy(legacy, {
    get(target, key) {
      if (key === "isTransaction") return undefined
      const value = Reflect.get(target, key)
      return typeof value === "function" ? value.bind(target) : value
    },
  }),
)
const corruption = new Error('fts5: corruption found reading blob 1 from table "history_fts_idx"')
let attempts = 0
let heals = 0
const recover = () => {
  heals++
  return true
}
const attempt = (error: Error) => legacyDb.transaction(() => {
  attempts++
  if (!heals) throw error
})
legacy.exec("BEGIN")
assert.throws(() => withFtsRecovery(legacyDb, () => attempt(corruption), recover), (error) => error === corruption)
assert.equal(attempts, 1)
assert.equal(heals, 0)
assert.equal(
  recoverCorruptedFtsIndexes(legacyDb, corruption, [
    { table: "history_fts_idx", probe: () => FtsProbe.Corrupt, recover: () => ({ healed: true }) },
  ]),
  false,
)
const wrapped = new Error("outer query failed", { cause: new Error("transaction failed", { cause: corruption }) })
assert.throws(() => withFtsRecovery(legacyDb, () => { throw wrapped }, recover), (error) => error === wrapped)
assert.equal(heals, 0)
legacy.exec("ROLLBACK")
withFtsRecovery(legacyDb, () => attempt(new Error(corruption.message)), recover)
assert.equal(attempts, 3)
assert.equal(heals, 1)
legacy.close()

const db = init(dbPath)
const sqlite = db.$client
sqlite.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")
const recovery = createHistoryFtsRecovery()

let firstError = ""
const payload = {
  part_id: "prt_after_corrupt",
  session_id: "ses_1",
  message_id: "msg_1",
  project_id: "proj_1",
  kind: "assistant_text",
  tool_name: null,
  body: "fresh recovered payload needle_new_ok",
  body_idx: "fresh recovered payload needle_new_ok",
  time_created: 99999,
}

// Verify nested savepoint auto-abort does NOT mask corruption with "no such savepoint".
let nestedError = ""
try {
  db.transaction(
    (tx) => {
      tx.transaction((inner) => {
        upsertHistoryBody(inner as never, payload)
      })
    },
    { behavior: "immediate" },
  )
} catch (error) {
  nestedError = error instanceof Error ? `${error.message} ${(error as { cause?: Error }).cause?.message ?? ""}`.trim() : String(error)
  if (!isHistoryFtsCorruption(error) || /no such savepoint/i.test(nestedError)) {
    throw new Error(`expected unmasked corruption error from nested tx, got: ${nestedError}`)
  }
}
if (!nestedError) {
  throw new Error("expected nested transaction to throw on corrupted history_fts_idx")
}

// Exercise the writer's outer BEGIN IMMEDIATE and storage retry boundary on the Node driver.
const write = () => db.transaction((tx) => upsertHistoryBody(tx as never, payload), { behavior: "immediate" })
withFtsRecovery(db, write, (client, error) => {
  firstError = error instanceof Error ? `${error.message} ${(error as { cause?: Error }).cause?.message ?? ""}`.trim() : String(error)
  if (!isHistoryFtsCorruption(error)) {
    throw new Error(`expected corruption error, got: ${firstError}`)
  }
  return recoverCorruptedFtsIndexes(client, error, [
    {
      table: "history_fts_idx",
      // The real driver names this index; the anonymous probe must not be necessary.
      probe: () => FtsProbe.Skipped,
      recover(target, cause) {
        const result = recovery.recover(target as never, cause)
        if (!result.healed || result.status !== HistoryFtsHealStatus.Rebuilt) {
          throw new Error(`expected Rebuilt heal result, got: ${JSON.stringify(result)}`)
        }
        return result
      },
    },
  ])
})

sqlite.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('integrity-check')")
const newHits = (sqlite.prepare("SELECT count(*) AS n FROM history_fts_idx WHERE history_fts_idx MATCH 'needle_new_ok'").get() as { n: number }).n
const oldHits = (sqlite.prepare("SELECT count(*) AS n FROM history_fts_idx WHERE history_fts_idx MATCH 't1_0_b0'").get() as { n: number }).n

// Verify JsonMigration-style manual BEGIN TRANSACTION + SAVEPOINT wrapping top-level
// upsertHistoryBody(db) and db.transaction(...) works cleanly under node:sqlite without
// "cannot start a transaction within a transaction", passes a real NodeSQLiteTransaction
// (with nestedIndex and rollback()), and releases downgraded savepoints on rollback.
sqlite.exec("BEGIN TRANSACTION")
sqlite.exec("SAVEPOINT import_batch")
upsertHistoryBody(db as never, {
  ...payload,
  part_id: "prt_manual_tx_1",
  body: "manual_tx_needle_ok",
  body_idx: "manual_tx_needle_ok",
})
let sawNestedIndex: number | undefined
let sawRollbackFn = false
let rollbackThrew = false
try {
  db.transaction((tx) => {
    sawNestedIndex = (tx as unknown as { nestedIndex?: number }).nestedIndex
    sawRollbackFn = typeof (tx as unknown as { rollback?: () => never }).rollback === "function"
    upsertHistoryBody(tx as never, {
      ...payload,
      part_id: "prt_manual_tx_rolled_back",
      body: "manual_tx_should_rollback",
      body_idx: "manual_tx_should_rollback",
    })
    tx.rollback()
  })
} catch {
  rollbackThrew = true
}
if (!rollbackThrew || sawNestedIndex !== 1 || !sawRollbackFn) {
  throw new Error(`unexpected downgraded tx handle: nestedIndex=${String(sawNestedIndex)} rollbackFn=${sawRollbackFn} threw=${rollbackThrew}`)
}
db.transaction((tx) => {
  upsertHistoryBody(tx as never, {
    ...payload,
    part_id: "prt_manual_tx_2",
    body: "manual_tx_nested_ok",
    body_idx: "manual_tx_nested_ok",
  })
})
sqlite.exec("RELEASE import_batch")
sqlite.exec("COMMIT")
const manualTxHits = (
  sqlite.prepare("SELECT count(*) AS n FROM history_fts_idx WHERE history_fts_idx MATCH 'manual_tx_needle_ok'").get() as { n: number }
).n
const manualNestedHits = (
  sqlite.prepare("SELECT count(*) AS n FROM history_fts_idx WHERE history_fts_idx MATCH 'manual_tx_nested_ok'").get() as { n: number }
).n
const rolledBackHits = (
  sqlite.prepare("SELECT count(*) AS n FROM history_fts WHERE part_id = 'prt_manual_tx_rolled_back'").get() as { n: number }
).n
if (rolledBackHits !== 0) {
  throw new Error(`expected rolled-back savepoint row to be absent, got ${rolledBackHits}`)
}
sqlite.close()

console.log(JSON.stringify({ ok: true, firstError, newHits, oldHits, manualTxHits, manualNestedHits, rolledBackHits }))
