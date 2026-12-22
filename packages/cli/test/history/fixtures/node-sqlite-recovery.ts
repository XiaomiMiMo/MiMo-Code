import { init } from "../../../src/storage/db.node"
import { createHistoryFtsRecovery, HistoryFtsHealStatus, isHistoryFtsCorruption } from "../../../src/history/recovery"
import { upsertHistoryBody } from "../../../src/history/chunk-write"

const dbPath = process.argv[2]
if (!dbPath) throw new Error("dbPath required")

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

try {
  // Exercise the exact History.Writer transaction shape (single outer BEGIN IMMEDIATE;
  // upsertHistoryBody skips redundant savepoint inside an active transaction).
  db.transaction(
    (tx) => {
      upsertHistoryBody(tx as never, payload)
    },
    { behavior: "immediate" },
  )
} catch (error) {
  firstError = error instanceof Error ? `${error.message} ${(error as { cause?: Error }).cause?.message ?? ""}`.trim() : String(error)
  if (!isHistoryFtsCorruption(error)) {
    throw new Error(`expected corruption error, got: ${firstError}`)
  }
  const healed = recovery.recover(db as never, error)
  if (!healed.healed || healed.status !== HistoryFtsHealStatus.Rebuilt) {
    throw new Error(`expected Rebuilt heal result, got: ${JSON.stringify(healed)}`)
  }
  db.transaction(
    (tx) => {
      upsertHistoryBody(tx as never, payload)
    },
    { behavior: "immediate" },
  )
}

sqlite.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('integrity-check')")
const newHits = (sqlite.prepare("SELECT count(*) AS n FROM history_fts_idx WHERE history_fts_idx MATCH 'needle_new_ok'").get() as { n: number }).n
const oldHits = (sqlite.prepare("SELECT count(*) AS n FROM history_fts_idx WHERE history_fts_idx MATCH 't1_0_b0'").get() as { n: number }).n

// Verify JsonMigration-style manual BEGIN TRANSACTION + SAVEPOINT wrapping top-level
// upsertHistoryBody(db) and db.transaction(...) works cleanly under node:sqlite without
// "cannot start a transaction within a transaction".
sqlite.exec("BEGIN TRANSACTION")
sqlite.exec("SAVEPOINT import_batch")
upsertHistoryBody(db as never, {
  ...payload,
  part_id: "prt_manual_tx_1",
  body: "manual_tx_needle_ok",
  body_idx: "manual_tx_needle_ok",
})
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
sqlite.close()

console.log(JSON.stringify({ ok: true, firstError, newHits, oldHits, manualTxHits, manualNestedHits }))
