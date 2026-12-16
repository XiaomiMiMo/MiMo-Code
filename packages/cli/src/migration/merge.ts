// Desktop data migration: merge another device's engine database into this one.
//
// Pure SQL over a caller-provided SQLite handle (node:sqlite DatabaseSync and bun:sqlite
// Database share this shape). It never touches the engine's global paths, logging or its
// Database singleton, so Desktop can load this module alone inside a worker thread with its
// own connection while the engine is paused.
//
// Rules (see Desktop docs/specs/10-settings/data-migration/design.md D5 / D8):
// - Copy only columns present in both databases (tolerates additive schema drift); refuse when
//   the incoming database was migrated by a newer engine than this one.
// - Projects referenced by imported sessions are inserted if new, or updated in place
//   (ON CONFLICT DO UPDATE) only when they are conflicting shared projects not in keepProjects.
//   Non-conflicting shared projects and kept projects stay untouched (preserving local sandboxes,
//   vcs, and timestamps). Never INSERT OR REPLACE: REPLACE deletes first and the session foreign
//   key cascades away local sessions.
// - Paths are rewritten by a caller-provided function, only in rows this merge writes, so local and
//   kept rows never change. The caller owns the path forms (raw, JSON-escaped, file:// URLs).
// - task_event ids are autoincrement and are not copied (rows are ordered by source id).
//   history_fts has no foreign key, so rows of overwritten sessions are deleted explicitly, paths
//   in body/body_idx are synced, and unfinished external-content FTS5 migrations drop triggers
//   before deleting/updating history_fts to avoid FTS5 index corruption.
// - session_prefix_snapshot (a cache), external_import / claude_import (machine paths),
//   session_share (legacy share records), permission_grant (legacy session permission grants), and
//   permission (device-local project permission grants) are deliberately not migrated.

import { createHash } from "node:crypto"

export interface SqlStatement {
  all(...params: unknown[]): unknown[]
  get(...params: unknown[]): unknown
  run(...params: unknown[]): unknown
  finalize?(): void
}

export interface SqlHandle {
  exec(sql: string): void
  prepare(sql: string): SqlStatement
}

/** Finalize every prepared statement created during `fn` so strict `db.close(true)` / `DETACH` never hits SQLITE_BUSY. */
function withAutoFinalize<T>(db: SqlHandle, fn: (scoped: SqlHandle) => T): T {
  const stmts: SqlStatement[] = []
  const scoped: SqlHandle = {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const stmt = db.prepare(sql)
      stmts.push(stmt)
      return stmt
    },
  }
  try {
    return fn(scoped)
  } finally {
    for (let i = stmts.length - 1; i >= 0; i--) {
      try {
        stmts[i]!.finalize?.()
      } catch {
        /* already finalized */
      }
    }
  }
}

/** Tables keyed by a session column, copied for imported sessions, in insertion order. */
export const SESSION_TABLES: ReadonlyArray<{
  table: string
  column: string
  skip?: readonly string[]
  orderBy?: string
}> = [
  { table: "session", column: "id" },
  { table: "message", column: "session_id" },
  { table: "part", column: "session_id" },
  { table: "todo", column: "session_id" },
  { table: "task", column: "session_id" },
  { table: "task_event", column: "session_id", skip: ["id"], orderBy: "id" },
  { table: "inbox", column: "receiver_session_id" },
  { table: "inbox_lane_state", column: "session_id" },
  { table: "inbox_session_epoch", column: "session_id" },
  { table: "actor_registry", column: "session_id" },
  { table: "workflow_run", column: "session_id" },
  { table: "history_fts", column: "session_id" },
]

/** Local-only session-keyed tables cleaned explicitly when an overwritten session is removed. */
export const LOCAL_ONLY_SESSION_TABLES: ReadonlyArray<{ table: string; column: string }> = [
  { table: "session_prefix_snapshot", column: "session_id" },
  { table: "external_import", column: "session_id" },
  { table: "claude_import", column: "session_id" },
  { table: "session_share", column: "session_id" },
  { table: "permission_grant", column: "parent_session_id" },
]

const TEMP_TABLES = ["mig_roots", "mig_doomed", "mig_ids", "mig_projects", "mig_workspaces"] as const

const HISTORY_FTS_TRIGGERS = ["history_fts_ai", "history_fts_ad", "history_fts_au"] as const

export class MigrationEngineVersionError extends Error {
  constructor(
    readonly incoming: number,
    readonly local: number,
  ) {
    super("the incoming data was written by a newer version of the engine")
    this.name = "MigrationEngineVersionError"
  }
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

function hasTable(db: SqlHandle, schema: string, table: string): boolean {
  return !!db.prepare(`SELECT 1 FROM ${quote(schema)}.sqlite_master WHERE type='table' AND name=?`).get(table)
}

function columns(db: SqlHandle, schema: string, table: string): string[] {
  return (db.prepare(`PRAGMA ${quote(schema)}.table_info(${quote(table)})`).all() as { name: string }[]).map((c) => c.name)
}

/**
 * Matches `buildSearchIndexText` in `src/history/extract.ts` without pulling engine modules into
 * the standalone migration bundle: isolate Han chars so unicode61 phrases match mixed CJK text.
 */
function buildSearchIndexText(text: string): string {
  return text
    .replace(/([\p{Script=Han}])(?=\p{Script=Han})/gu, "$1 ")
    .replace(/([\p{Script=Han}])(?=[\p{L}\p{N}])/gu, "$1 ")
    .replace(/([\p{L}\p{N}])(?=\p{Script=Han})/gu, "$1 ")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * External-content FTS5 triggers (`history_fts_ad` / `history_fts_au`) must not fire while an
 * unfinished `history_index_migration` has unindexed pre-existing rows (`fts_end > 0`): deleting
 * or updating an unindexed row in an external-content FTS5 table corrupts the index. Dropping the
 * triggers matches `migrateIndexBatch`; its `finalize` phase runs full `rebuild` and restores them.
 */
function guardHistoryFts(db: SqlHandle): boolean {
  if (!hasTable(db, "main", "history_index_migration")) return false
  const pending = db
    .prepare(`SELECT 1 FROM main.history_index_migration WHERE phase != 'done' AND fts_end > 0 LIMIT 1`)
    .get()
  if (!pending) return false
  for (const trigger of HISTORY_FTS_TRIGGERS) {
    db.exec(`DROP TRIGGER IF EXISTS main.${quote(trigger)}`)
  }
  return true
}

function advancePendingHistoryMigration(db: SqlHandle): void {
  if (!hasTable(db, "main", "history_index_migration")) return
  const pending = db.prepare(`SELECT 1 FROM main.history_index_migration WHERE phase != 'done' LIMIT 1`).get()
  if (!pending) return
  const maxFts = hasTable(db, "main", "history_fts")
    ? Number(((db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS m FROM main.history_fts`).get() as { m: number })?.m) ?? 0)
    : 0
  const maxPart = hasTable(db, "main", "part")
    ? Number(((db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS m FROM main.part`).get() as { m: number })?.m) ?? 0)
    : 0
  db.prepare(
    `UPDATE main.history_index_migration
     SET fts_end = MAX(fts_end, ?), part_end = MAX(part_end, ?)
     WHERE phase != 'done'`,
  ).run(maxFts, maxPart)
}

function dropTempTables(db: SqlHandle): void {
  for (const table of TEMP_TABLES) {
    db.exec(`DROP TABLE IF EXISTS temp.${quote(table)}`)
  }
}

function rollbackQuietly(db: SqlHandle): void {
  try {
    db.exec("ROLLBACK")
  } catch {
    // SQLite may have auto-rolled back on SQLITE_FULL or I/O errors; preserve the original error.
  }
  try {
    dropTempTables(db)
  } catch {
    // Best-effort cleanup after rollback.
  }
}

/** Creation time of the newest applied engine migration (0 when unknown). */
export function schemaVersion(db: SqlHandle, schema = "main"): number {
  return withAutoFinalize(db, (s) => {
    if (!hasTable(s, schema, "__drizzle_migrations")) return 0
    const row = s
      .prepare(`SELECT max(created_at) AS v FROM ${quote(schema)}.__drizzle_migrations`)
      .get() as { v: number | null } | undefined
    return Number(row?.v ?? 0)
  })
}

export interface SessionInfo {
  id: string
  title: string
  updatedAt: number
  messages: number
  fingerprint: string
}

/**
 * Top-level sessions with a content fingerprint covering the root session and all descendant
 * sessions (parent_id chain). Two devices hold the same content when the fingerprints match.
 */
export function sessionInfos(db: SqlHandle, schema = "main"): Map<string, SessionInfo> {
  return withAutoFinalize(db, (s) => sessionInfosInner(s, schema))
}

function sessionInfosInner(db: SqlHandle, schema = "main"): Map<string, SessionInfo> {
  const q = quote(schema)
  const rows = db
    .prepare(
      `WITH RECURSIVE tree(id, root_id) AS (
         SELECT id, id FROM ${q}.session WHERE parent_id IS NULL
         UNION
         SELECT s.id, t.root_id FROM ${q}.session s JOIN tree t ON s.parent_id = t.id
       ),
       desc_stats AS (
         SELECT t.root_id,
                count(*) - 1 AS descendants,
                max(CASE WHEN s.id != t.root_id THEN s.time_updated ELSE 0 END) AS desc_updated
         FROM tree t
         JOIN ${q}.session s ON s.id = t.id
         GROUP BY t.root_id
       ),
       msg_stats AS (
         SELECT t.root_id,
                sum(CASE WHEN m.session_id = t.root_id THEN 1 ELSE 0 END) AS root_messages,
                count(*) AS tree_messages,
                max(m.id) AS last_message,
                max(m.time_updated) AS message_updated
         FROM tree t
         JOIN ${q}.message m ON m.session_id = t.id
         GROUP BY t.root_id
       ),
       part_stats AS (
         SELECT t.root_id,
                count(*) AS tree_parts,
                max(p.id) AS last_part,
                max(p.time_updated) AS part_updated
         FROM tree t
         JOIN ${q}.part p ON p.session_id = t.id
         GROUP BY t.root_id
       )
       SELECT s.id, s.title, s.time_updated, s.time_archived,
              COALESCE(d.descendants, 0) AS descendants,
              COALESCE(d.desc_updated, 0) AS desc_updated,
              COALESCE(m.root_messages, 0) AS messages,
              COALESCE(m.tree_messages, 0) AS tree_messages,
              m.last_message,
              m.message_updated,
              COALESCE(p.tree_parts, 0) AS parts,
              p.last_part,
              p.part_updated
       FROM ${q}.session s
       LEFT JOIN desc_stats d ON d.root_id = s.id
       LEFT JOIN msg_stats m ON m.root_id = s.id
       LEFT JOIN part_stats p ON p.root_id = s.id
       WHERE s.parent_id IS NULL`,
    )
    .all() as Array<{
    id: string
    title: string
    time_updated: number
    time_archived: number | null
    descendants: number
    desc_updated: number
    messages: number
    tree_messages: number
    last_message: string | null
    message_updated: number | null
    parts: number
    last_part: string | null
    part_updated: number | null
  }>
  const out = new Map<string, SessionInfo>()
  for (const r of rows) {
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          r.title,
          r.time_archived,
          r.descendants,
          r.desc_updated,
          r.tree_messages,
          r.last_message,
          r.message_updated,
          r.parts,
          r.last_part,
          r.part_updated,
        ]),
      )
      .digest("hex")
    const updatedAt = Math.max(
      Number(r.time_updated),
      Number(r.desc_updated ?? 0),
      Number(r.message_updated ?? 0),
      Number(r.part_updated ?? 0),
    )
    out.set(r.id, { id: r.id, title: r.title, updatedAt, messages: Number(r.messages), fingerprint })
  }
  return out
}

export interface SessionConflict {
  id: string
  title: string
  localUpdatedAt: number
  incomingUpdatedAt: number
  localMessages: number
  incomingMessages: number
}

/** Sessions present on both devices whose content differs. Identical ones are skipped silently. */
export function sessionConflicts(local: Map<string, SessionInfo>, incoming: Map<string, SessionInfo>): SessionConflict[] {
  const out: SessionConflict[] = []
  for (const [id, inc] of incoming) {
    const mine = local.get(id)
    if (!mine || mine.fingerprint === inc.fingerprint) continue
    out.push({
      id,
      title: inc.title || mine.title,
      localUpdatedAt: mine.updatedAt,
      incomingUpdatedAt: inc.updatedAt,
      localMessages: mine.messages,
      incomingMessages: inc.messages,
    })
  }
  return out
}

/** Projects present on both devices whose user-visible info differs (the incoming worktree compared after rewrite). */
export interface ProjectConflict {
  id: string
  name: string
  localName: string
  incomingName: string
  localWorktree: string
  incomingWorktree: string
  localUpdatedAt: number
  incomingUpdatedAt: number
}

type ProjectRow = {
  id: string
  worktree: string
  name: string | null
  icon_url: string | null
  icon_color: string | null
  commands: string | null
  time_updated: number
}

function projectRows(db: SqlHandle, schema: string): Map<string, ProjectRow> {
  if (!hasTable(db, schema, "project")) return new Map()
  const have = columns(db, schema, "project")
  const col = (c: string) => (have.includes(c) ? quote(c) : `NULL AS ${quote(c)}`)
  const rows = db
    .prepare(
      `SELECT id, worktree, ${col("name")}, ${col("icon_url")}, ${col("icon_color")}, ${col("commands")}, time_updated
       FROM ${quote(schema)}.project`,
    )
    .all() as ProjectRow[]
  return new Map(rows.map((r) => [r.id, r]))
}

/**
 * Projects referenced by incoming sessions that also exist locally with different name, icon,
 * commands or worktree. Identical ones (and projects only on one device) are not listed.
 */
export function projectConflicts(db: SqlHandle, incomingSchema: string, rewrite?: (text: string) => string): ProjectConflict[] {
  return withAutoFinalize(db, (s) => projectConflictsInner(s, incomingSchema, rewrite))
}

function projectConflictsInner(db: SqlHandle, incomingSchema: string, rewrite?: (text: string) => string): ProjectConflict[] {
  const local = projectRows(db, "main")
  const incoming = projectRows(db, incomingSchema)
  const used = new Set(
    (
      db
        .prepare(`SELECT DISTINCT project_id AS id FROM ${quote(incomingSchema)}.session`)
        .all() as { id: string }[]
    ).map((r) => r.id),
  )
  const out: ProjectConflict[] = []
  for (const [id, inc] of incoming) {
    const mine = local.get(id)
    if (!mine || !used.has(id)) continue
    const incWorktree = rewrite ? rewrite(inc.worktree) : inc.worktree
    const same =
      (mine.name ?? "") === (inc.name ?? "") &&
      (mine.icon_url ?? "") === (inc.icon_url ?? "") &&
      (mine.icon_color ?? "") === (inc.icon_color ?? "") &&
      (mine.commands ?? "") === (inc.commands ?? "") &&
      mine.worktree === incWorktree
    if (same) continue
    out.push({
      id,
      name: inc.name || mine.name || incWorktree,
      localName: mine.name ?? "",
      incomingName: inc.name ?? "",
      localWorktree: mine.worktree,
      incomingWorktree: incWorktree,
      localUpdatedAt: Number(mine.time_updated),
      incomingUpdatedAt: Number(inc.time_updated),
    })
  }
  return out
}

/** Text columns that may hold local file paths: scanned on export, rewritten for imported rows. */
export const PATH_COLUMNS = {
  session: ["directory"],
  message: ["data"],
  part: ["data"],
  project: ["worktree", "sandboxes"],
  workspace: ["directory"],
} as const satisfies Readonly<Record<string, readonly string[]>>

/** Distinct session directories and project roots (folders conversations run in). */
export function folderPaths(db: SqlHandle, schema = "main"): string[] {
  return withAutoFinalize(db, (s) => {
    const q = quote(schema)
    const out = new Set<string>()
    if (hasTable(s, schema, "session"))
      for (const r of s.prepare(`SELECT DISTINCT directory AS p FROM ${q}.session`).all() as { p: string | null }[])
        if (r.p) out.add(r.p)
    if (hasTable(s, schema, "project"))
      for (const r of s.prepare(`SELECT worktree AS p FROM ${q}.project`).all() as { p: string | null }[])
        if (r.p && r.p !== "/") out.add(r.p)
    return [...out]
  })
}

const PAGE = 500

/** Visit every non-empty value of PATH_COLUMNS in `schema`, a page at a time (bounded memory). */
export function scanText(db: SqlHandle, schema: string, fn: (text: string, table: string, column: string) => void): void {
  withAutoFinalize(db, (s) => scanTextInner(s, schema, fn))
}

function scanTextInner(db: SqlHandle, schema: string, fn: (text: string, table: string, column: string) => void): void {
  const q = quote(schema)
  for (const [table, cols] of Object.entries(PATH_COLUMNS)) {
    if (!hasTable(db, schema, table)) continue
    const have = columns(db, schema, table)
    const present = cols.filter((c) => have.includes(c))
    if (present.length === 0) continue
    const page = db.prepare(
      `SELECT rowid AS r, ${present.map(quote).join(", ")} FROM ${q}.${quote(table)} WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`,
    )
    let after = 0
    for (;;) {
      const rows = page.all(after) as Array<Record<string, unknown>>
      if (rows.length === 0) break
      for (const row of rows) {
        for (const c of present) {
          const v = row[c]
          if (typeof v === "string" && v) fn(v, table, c)
        }
      }
      after = Number(rows[rows.length - 1]!.r)
    }
  }
}

export interface MergePlan {
  /** Top-level session ids whose incoming version replaces the local one. */
  overwrite: readonly string[]
  /** Shared project ids whose local version is kept (incoming project row is not written). */
  keepProjects?: readonly string[]
  /** Rewrites local file paths inside the text of every row this merge writes. */
  rewrite?: (text: string) => string
}

export interface MergeResult {
  imported: number
  overwritten: number
  skipped: number
}

/** Session ids including every descendant session (parent_id chain). */
function withDescendants(db: SqlHandle, schema: string, roots: string[]): string[] {
  if (roots.length === 0) return []
  const q = quote(schema)
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS mig_roots (id text PRIMARY KEY)`)
  db.exec(`DELETE FROM mig_roots`)
  const insert = db.prepare(`INSERT OR IGNORE INTO mig_roots (id) VALUES (?)`)
  for (const id of roots) insert.run(id)
  const rows = db
    .prepare(
      `WITH RECURSIVE tree(id) AS (SELECT id FROM mig_roots
         UNION SELECT s.id FROM ${q}.session s JOIN tree t ON s.parent_id = t.id)
       SELECT id FROM tree`,
    )
    .all() as { id: string }[]
  return rows.map((r) => r.id)
}

function tempIds(db: SqlHandle, table: string, ids: Iterable<string>): void {
  const qt = quote(table)
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS ${qt} (id text PRIMARY KEY)`)
  db.exec(`DELETE FROM ${qt}`)
  const ins = db.prepare(`INSERT OR IGNORE INTO ${qt} (id) VALUES (?)`)
  for (const id of ids) ins.run(id)
}

function rewriteByIds(
  db: SqlHandle,
  table: string,
  cols: readonly string[],
  ids: readonly string[],
  rewrite: (text: string) => string,
): void {
  if (ids.length === 0 || !hasTable(db, "main", table)) return
  const have = columns(db, "main", table)
  const present = cols.filter((c) => have.includes(c))
  if (present.length === 0) return
  const qt = quote(table)
  const select = db.prepare(`SELECT rowid AS r, ${present.map(quote).join(", ")} FROM main.${qt} WHERE id = ?`)
  const update = db.prepare(`UPDATE main.${qt} SET ${present.map((c) => `${quote(c)} = ?`).join(", ")} WHERE rowid = ?`)
  for (const id of ids) {
    const row = select.get(id) as Record<string, unknown> | undefined
    if (!row) continue
    let changed = false
    const values = present.map((c) => {
      const v = row[c]
      if (typeof v !== "string" || !v) return v
      const next = rewrite(v)
      if (next !== v) changed = true
      return next
    })
    if (changed) update.run(...values, row.r)
  }
}

function rewriteBySessionIds(
  db: SqlHandle,
  table: string,
  cols: readonly string[],
  sessionIds: readonly string[],
  rewrite: (text: string) => string,
): void {
  if (sessionIds.length === 0 || !hasTable(db, "main", table)) return
  const have = columns(db, "main", table)
  const present = cols.filter((c) => have.includes(c))
  if (present.length === 0) return
  const qt = quote(table)
  const page = db.prepare(
    `SELECT rowid AS r, ${present.map(quote).join(", ")} FROM main.${qt}
     WHERE session_id = ? AND rowid > ? ORDER BY rowid LIMIT ${PAGE}`,
  )
  const update = db.prepare(`UPDATE main.${qt} SET ${present.map((c) => `${quote(c)} = ?`).join(", ")} WHERE rowid = ?`)
  for (const sid of sessionIds) {
    let after = 0
    for (;;) {
      const rows = page.all(sid, after) as Array<Record<string, unknown>>
      if (rows.length === 0) break
      for (const row of rows) {
        let changed = false
        const values = present.map((c) => {
          const v = row[c]
          if (typeof v !== "string" || !v) return v
          const next = rewrite(v)
          if (next !== v) changed = true
          return next
        })
        if (changed) update.run(...values, row.r)
      }
      after = Number(rows[rows.length - 1]!.r)
    }
  }
}

/** Rewrite path text of the rows written by this merge, using PK / (session_id, rowid) indexes. */
function rewriteWritten(
  db: SqlHandle,
  written: { sessions: readonly string[]; projects: readonly string[]; workspaces: readonly string[] },
  rewrite: (text: string) => string,
): void {
  rewriteByIds(db, "project", PATH_COLUMNS.project, written.projects, rewrite)
  rewriteByIds(db, "workspace", PATH_COLUMNS.workspace, written.workspaces, rewrite)
  rewriteByIds(db, "session", PATH_COLUMNS.session, written.sessions, rewrite)
  rewriteBySessionIds(db, "message", PATH_COLUMNS.message, written.sessions, rewrite)
  rewriteBySessionIds(db, "part", PATH_COLUMNS.part, written.sessions, rewrite)
}

/**
 * Sync written history_fts rows: rewrite paths in `body` (when `rewrite` is given) and rebuild
 * `body_idx` whenever `body` changed or the incoming row lacked a populated v8 `body_idx`.
 */
function syncWrittenHistoryFts(
  db: SqlHandle,
  sessionIds: readonly string[],
  rewrite?: (text: string) => string,
): void {
  if (sessionIds.length === 0 || !hasTable(db, "main", "history_fts")) return
  const have = columns(db, "main", "history_fts")
  if (!have.includes("body")) return
  const hasBodyIdx = have.includes("body_idx")
  if (!rewrite && !hasBodyIdx) return

  const page = db.prepare(
    hasBodyIdx
      ? `SELECT rowid AS r, body, body_idx FROM main.history_fts WHERE session_id = ? AND rowid > ? ORDER BY rowid LIMIT ${PAGE}`
      : `SELECT rowid AS r, body FROM main.history_fts WHERE session_id = ? AND rowid > ? ORDER BY rowid LIMIT ${PAGE}`,
  )
  const update = db.prepare(
    hasBodyIdx
      ? `UPDATE main.history_fts SET body = ?, body_idx = ? WHERE rowid = ?`
      : `UPDATE main.history_fts SET body = ? WHERE rowid = ?`,
  )

  for (const sid of sessionIds) {
    let after = 0
    for (;;) {
      const rows = page.all(sid, after) as Array<{ r: number; body: string; body_idx?: string }>
      if (rows.length === 0) break
      for (const row of rows) {
        const body = typeof row.body === "string" ? row.body : ""
        const nextBody = rewrite && body ? rewrite(body) : body
        if (hasBodyIdx) {
          const curIdx = typeof row.body_idx === "string" ? row.body_idx : ""
          const needsIdx = nextBody !== body || (curIdx === "" && nextBody !== "")
          if (needsIdx) {
            update.run(nextBody, buildSearchIndexText(nextBody), row.r)
          }
        } else if (nextBody !== body) {
          update.run(nextBody, row.r)
        }
      }
      after = Number(rows[rows.length - 1]!.r)
    }
  }
}

/**
 * Merge the attached incoming database (schema `incoming`) into main in one transaction.
 * The caller attaches it first: `ATTACH DATABASE '<path>' AS incoming` and enables
 * `PRAGMA foreign_keys = ON`.
 */
export function merge(db: SqlHandle, plan: MergePlan, incoming = "incoming"): MergeResult {
  return withAutoFinalize(db, (s) => mergeInner(s, plan, incoming))
}

function mergeInner(db: SqlHandle, plan: MergePlan, incoming = "incoming"): MergeResult {
  const fk = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined
  if (Number(fk?.foreign_keys ?? 0) !== 1) {
    throw new Error("PRAGMA foreign_keys must be ON before merge")
  }

  const localVersion = schemaVersion(db)
  const incomingVersion = schemaVersion(db, incoming)
  if (incomingVersion > localVersion) throw new MigrationEngineVersionError(incomingVersion, localVersion)

  const inc = quote(incoming)
  const localIds = new Set(
    (db.prepare(`SELECT id FROM main.session WHERE parent_id IS NULL`).all() as { id: string }[]).map((r) => r.id),
  )
  const incomingRoots = (
    db.prepare(`SELECT id FROM ${inc}.session WHERE parent_id IS NULL`).all() as { id: string }[]
  ).map((r) => r.id)
  const incomingRootSet = new Set(incomingRoots)
  const overwrite = new Set(plan.overwrite.filter((id) => localIds.has(id) && incomingRootSet.has(id)))
  const roots = incomingRoots.filter((id) => !localIds.has(id) || overwrite.has(id))

  db.exec("BEGIN IMMEDIATE")
  try {
    // Protect external-content FTS5 from delete/update trigger corruption when an unfinished
    // background history_index_migration still has unindexed rows.
    guardHistoryFts(db)

    // 1. Remove overwritten sessions (with descendants) from main, explicitly deleting every
    //    session-keyed table in child-to-parent order instead of relying on ON DELETE CASCADE.
    const doomed = withDescendants(db, "main", [...overwrite])
    if (doomed.length > 0) {
      tempIds(db, "mig_doomed", doomed)
      for (const { table, column } of LOCAL_ONLY_SESSION_TABLES) {
        if (!hasTable(db, "main", table)) continue
        db.exec(`DELETE FROM main.${quote(table)} WHERE ${quote(column)} IN (SELECT id FROM mig_doomed)`)
      }
      for (const { table, column } of [...SESSION_TABLES].reverse()) {
        if (!hasTable(db, "main", table)) continue
        db.exec(`DELETE FROM main.${quote(table)} WHERE ${quote(column)} IN (SELECT id FROM mig_doomed)`)
      }
    }

    // 2. Sessions to import: incoming roots not kept locally, plus their descendants.
    //    Verify no imported root or descendant collides with any surviving local session.
    const importedSessionIds = withDescendants(db, incoming, roots)
    tempIds(db, "mig_ids", importedSessionIds)
    const collision = db
      .prepare(`SELECT m.id FROM mig_ids m JOIN main.session s ON s.id = m.id LIMIT 1`)
      .get() as { id: string } | undefined
    if (collision) {
      throw new Error(`incoming session id ${collision.id} conflicts with a local session`)
    }

    // 3. Projects and workspaces referenced by imported sessions:
    //    - New projects (absent locally) are inserted.
    //    - Conflicting shared projects not in keepProjects are updated in place.
    //    - Non-conflicting shared projects and kept projects are untouched so local-only
    //      fields (sandboxes, vcs, timestamps) are preserved.
    const localProjectIds = hasTable(db, "main", "project")
      ? new Set((db.prepare(`SELECT id FROM main.project`).all() as { id: string }[]).map((r) => r.id))
      : new Set<string>()
    const keep = new Set((plan.keepProjects ?? []).filter((id) => localProjectIds.has(id)))
    const conflictingProjects = new Set(projectConflicts(db, incoming, plan.rewrite).map((c) => c.id))
    const referencedProjects =
      importedSessionIds.length > 0 && hasTable(db, incoming, "project")
        ? (
            db
              .prepare(
                `SELECT DISTINCT p.id FROM ${inc}.project p
                 WHERE p.id IN (SELECT project_id FROM ${inc}.session WHERE id IN (SELECT id FROM mig_ids))`,
              )
              .all() as { id: string }[]
          ).map((r) => r.id)
        : []
    const writtenProjectIds = [
      ...new Set([
        ...referencedProjects.filter((id) => !localProjectIds.has(id)),
        ...[...conflictingProjects].filter((id) => !keep.has(id)),
      ]),
    ]
    const writtenProjectSet = new Set(writtenProjectIds)
    tempIds(db, "mig_projects", writtenProjectIds)

    if (writtenProjectIds.length > 0 && hasTable(db, "main", "project") && hasTable(db, incoming, "project")) {
      const mainCols = columns(db, "main", "project")
      const shared = columns(db, incoming, "project").filter((c) => mainCols.includes(c))
      const updates = shared.filter((c) => c !== "id").map((c) => `${quote(c)} = excluded.${quote(c)}`)
      const conflictClause = updates.length > 0 ? `ON CONFLICT(id) DO UPDATE SET ${updates.join(", ")}` : `ON CONFLICT(id) DO NOTHING`
      db.exec(
        `INSERT INTO main.project (${shared.map(quote).join(", ")})
         SELECT ${shared.map(quote).join(", ")} FROM ${inc}.project WHERE id IN (SELECT id FROM mig_projects)
         ${conflictClause}`,
      )
    }

    // Workspaces: insert missing workspaces referenced by imported sessions (even under kept or
    // non-conflicting shared projects so session.workspace_id never dangles) or belonging to
    // written projects; only update an existing local workspace when its project is being
    // overwritten and incoming contains that workspace id.
    let writtenWorkspaceIds: string[] = []
    if (hasTable(db, "main", "workspace") && hasTable(db, incoming, "workspace")) {
      const localWorkspaceIds = new Set(
        (db.prepare(`SELECT id FROM main.workspace`).all() as { id: string }[]).map((r) => r.id),
      )
      const incomingSessionCols = columns(db, incoming, "session")
      const hasWorkspaceCol = incomingSessionCols.includes("workspace_id")
      const candidateWorkspaces =
        writtenProjectIds.length > 0 || (hasWorkspaceCol && importedSessionIds.length > 0)
          ? (db
              .prepare(
                hasWorkspaceCol
                  ? `SELECT id, project_id FROM ${inc}.workspace
                     WHERE project_id IN (SELECT id FROM mig_projects)
                        OR id IN (SELECT workspace_id FROM ${inc}.session WHERE id IN (SELECT id FROM mig_ids) AND workspace_id IS NOT NULL)`
                  : `SELECT id, project_id FROM ${inc}.workspace
                     WHERE project_id IN (SELECT id FROM mig_projects)`,
              )
              .all() as Array<{ id: string; project_id: string }>)
          : []
      writtenWorkspaceIds = candidateWorkspaces
        .filter(
          (w) =>
            (localProjectIds.has(w.project_id) || writtenProjectSet.has(w.project_id)) &&
            (!localWorkspaceIds.has(w.id) || writtenProjectSet.has(w.project_id)),
        )
        .map((w) => w.id)
      tempIds(db, "mig_workspaces", writtenWorkspaceIds)

      if (writtenWorkspaceIds.length > 0) {
        const mainCols = columns(db, "main", "workspace")
        const shared = columns(db, incoming, "workspace").filter((c) => mainCols.includes(c))
        const updates = shared.filter((c) => c !== "id").map((c) => `${quote(c)} = excluded.${quote(c)}`)
        const conflictClause = updates.length > 0 ? `ON CONFLICT(id) DO UPDATE SET ${updates.join(", ")}` : `ON CONFLICT(id) DO NOTHING`
        db.exec(
          `INSERT INTO main.workspace (${shared.map(quote).join(", ")})
           SELECT ${shared.map(quote).join(", ")} FROM ${inc}.workspace WHERE id IN (SELECT id FROM mig_workspaces)
           ${conflictClause}`,
        )
      }
    }

    // 4. Session-keyed tables, shared columns only. Plain INSERT INTO so any unexpected FK,
    //    NOT NULL, CHECK, or UNIQUE violation aborts and rolls back the whole transaction.
    if (importedSessionIds.length > 0) {
      for (const { table, column, skip, orderBy } of SESSION_TABLES) {
        if (!hasTable(db, "main", table) || !hasTable(db, incoming, table)) continue
        const mine = columns(db, "main", table)
        const incCols = columns(db, incoming, table)
        const shared = incCols.filter((c) => mine.includes(c) && !skip?.includes(c))
        if (shared.length === 0) continue
        const order = orderBy && incCols.includes(orderBy) ? ` ORDER BY ${quote(orderBy)}` : ""
        db.exec(
          `INSERT INTO main.${quote(table)} (${shared.map(quote).join(", ")})
           SELECT ${shared.map(quote).join(", ")} FROM ${inc}.${quote(table)}
           WHERE ${quote(column)} IN (SELECT id FROM mig_ids)${order}`,
        )
      }
    }

    // 5. Point paths of the written rows at this device (local and kept rows are untouched),
    //    and keep history_fts body/body_idx aligned with rewritten paths and v8 FTS indexing.
    if (plan.rewrite) {
      rewriteWritten(
        db,
        { sessions: importedSessionIds, projects: writtenProjectIds, workspaces: writtenWorkspaceIds },
        plan.rewrite,
      )
    }
    syncWrittenHistoryFts(db, importedSessionIds, plan.rewrite)
    advancePendingHistoryMigration(db)

    dropTempTables(db)
    db.exec("COMMIT")
  } catch (err) {
    rollbackQuietly(db)
    throw err
  }
  return { imported: roots.length - overwrite.size, overwritten: overwrite.size, skipped: incomingRoots.length - roots.length }
}

/**
 * Re-home every session of project `from` onto project `to` (re-pointing a migrated project
 * at a folder this device already uses). The emptied project row is removed.
 */
export function rebindProject(db: SqlHandle, from: string, to: string): number {
  return withAutoFinalize(db, (s) => rebindProjectInner(s, from, to))
}

function rebindProjectInner(db: SqlHandle, from: string, to: string): number {
  if (from === to) return 0
  db.exec("BEGIN IMMEDIATE")
  try {
    const target = db.prepare(`SELECT 1 FROM main.project WHERE id = ?`).get(to)
    if (!target) throw new Error(`target project ${to} does not exist`)
    guardHistoryFts(db)
    const moved = db.prepare(`UPDATE main.session SET project_id = ? WHERE project_id = ?`).run(to, from) as { changes?: number }
    if (hasTable(db, "main", "history_fts")) db.prepare(`UPDATE main.history_fts SET project_id = ? WHERE project_id = ?`).run(to, from)
    if (hasTable(db, "main", "workspace")) db.prepare(`UPDATE main.workspace SET project_id = ? WHERE project_id = ?`).run(to, from)
    db.prepare(`DELETE FROM main.project WHERE id = ? AND NOT EXISTS (SELECT 1 FROM main.session WHERE project_id = ?)`).run(from, from)
    db.exec("COMMIT")
    return Number(moved?.changes ?? 0)
  } catch (err) {
    rollbackQuietly(db)
    throw err
  }
}
