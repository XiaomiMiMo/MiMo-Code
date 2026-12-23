import { Database } from "../../src/storage"
import { HistoryIndexMigrationTable as State } from "../../src/history/fts.sql"
import { migrateIndexBatch, MIGRATION_VERSION, stopIndexMigration } from "../../src/history/migration"

export function finalizeHistoryIndex(db = Database.Client()) {
  stopIndexMigration(db)
  // Another test can leave even a 'done' migration without triggers. Run the real rebuild before test writes.
  db.insert(State)
    .values({ version: MIGRATION_VERSION, phase: "finalize", cursor: 0, fts_end: 0, part_end: 0 })
    .onConflictDoUpdate({ target: State.version, set: { phase: "finalize" } })
    .run()
  migrateIndexBatch(db)
  return db
}
