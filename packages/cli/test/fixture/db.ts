import type { SQLiteTable } from "drizzle-orm/sqlite-core"
import {
  assertTestDatabaseIsolation,
  isIsolatedTestPath,
  TEST_ISOLATION_ENV,
  UnisolatedTestDatabaseError,
} from "@mimo-ai/shared/test-isolation"
import { Database } from "../../src/storage"
import { HistoryFtsTable } from "../../src/history/fts.sql"
import { ExternalImportTable } from "../../src/session/external-import.sql"
import { MessageTable, PartTable, SessionTable } from "../../src/session/session.sql"
import { ProjectTable } from "../../src/project/project.sql"
import { Instance } from "../../src/project/instance"

const TABLE_NAME_PATTERN = /^[a-z_][a-z0-9_]*$/i

/**
 * Guard every destructive whole-table wipe in tests so that even if a suite is
 * somehow executed against a non-isolated DB (or outside standard test argv/env),
 * it refuses to delete rows.
 */
export function assertSafeTestDatabaseReset(): void {
  if (process.env[TEST_ISOLATION_ENV] !== "1") {
    throw new UnisolatedTestDatabaseError(
      `Refusing destructive test table reset without ${TEST_ISOLATION_ENV}=1 (Database.Path=${Database.Path}). Run tests via \`bun run test\` or \`cd packages/cli && bun test\`.`,
    )
  }
  if (!isIsolatedTestPath(Database.Path)) {
    throw new UnisolatedTestDatabaseError(
      `Refusing destructive test table reset on non-isolated database (${Database.Path}).`,
    )
  }
  assertTestDatabaseIsolation(Database.Path)
}

export function clearTestTable(table: SQLiteTable): void {
  assertSafeTestDatabaseReset()
  Database.use((db) => db.delete(table).run())
}

export function clearTestTablesByName(tables: readonly string[]): void {
  assertSafeTestDatabaseReset()
  const client = Database.Client().$client
  for (const table of tables) {
    if (!TABLE_NAME_PATTERN.test(table)) {
      throw new Error(`Invalid SQLite table identifier: ${JSON.stringify(table)}`)
    }
    client.exec(`DELETE FROM "${table}"`)
  }
}

export async function resetHistoryTestTables(options?: {
  includeExternalImport?: boolean
  includeHistoryFts?: boolean
  disposeInstances?: boolean
}): Promise<void> {
  assertSafeTestDatabaseReset()
  if (options?.disposeInstances !== false) {
    await Instance.disposeAll()
  }
  Database.use((db) => {
    if (options?.includeExternalImport) db.delete(ExternalImportTable).run()
    if (options?.includeHistoryFts !== false) db.delete(HistoryFtsTable).run()
    db.delete(PartTable).run()
    db.delete(MessageTable).run()
    db.delete(SessionTable).run()
    db.delete(ProjectTable).run()
  })
}
