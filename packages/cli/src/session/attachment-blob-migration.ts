import { and, asc, eq, gt, lte, sql } from "drizzle-orm"
import type { Database } from "../storage"
import { AttachmentBlobMigrationTable as State, PartTable } from "./session.sql"
import { AttachmentBlob } from "./attachment-blob"
import { Log } from "../util"

/**
 * Background move of inline base64 media (user file parts and tool-result
 * attachments) and large completed tool outputs in existing `part` rows into
 * the blob store (session/attachment-blob.ts). New rows are externalized by
 * `createUserMessage` and the PartUpdated projector; this catches rows written
 * before externalization existed.
 *
 * Progress lives in the database it migrates (`attachment_blob_migration`: the
 * row exists while work remains, `cursor` is the last part rowid fully handled),
 * so every database file — and a restored copy of one — tracks its own state.
 *
 * Rows are scanned in bounded rowid windows so a long stretch without eligible
 * payloads cannot block past the time budget. Blobs are written before touching
 * the database (they are immutable and content-addressed), and the row is then
 * swapped with a compare-and-set on its exact previous content: a concurrent
 * update is never clobbered, and no SQLite lock is held during decoding or
 * file I/O. The cursor advances only past rows whose rewrite committed.
 */
const log = Log.create({ service: "attachment-blob.migration" })

export const VERSION = 2
/** Part rowids examined per scan step. */
export const SCAN_WINDOW = 128

type Client = ReturnType<typeof Database.Client>

/** Rewrite one row's stored data, or undefined when it carries no externalizable media. */
function externalizeRow(raw: string, root?: string) {
  let data: object
  try {
    data = JSON.parse(raw)
  } catch {
    return
  }
  const next = AttachmentBlob.externalizePart(data, root)
  return next === data ? undefined : next
}

/**
 * Migrate rows until `budgetMs` elapses. Returns true while work remains and
 * false once the table is exhausted (the state row is then deleted).
 */
export function migrateBatch(db: Client, input: { budgetMs: number; root?: string }) {
  const state = db.select().from(State).where(eq(State.version, VERSION)).get()
  if (!state) return false
  const started = performance.now()
  const rowid = sql<number>`part.rowid`
  const max = db.select({ max: sql<number | null>`max(part.rowid)` }).from(PartTable).get()?.max ?? 0
  let cursor = state.cursor
  try {
    // do/while: whatever the budget, each batch scans at least one window, so a
    // slow window scan (large rows, cold pages) can never stall the cursor.
    do {
      if (cursor >= max) {
        db.delete(State).where(eq(State.version, VERSION)).run()
        return false
      }
      const end = Math.min(cursor + SCAN_WINDOW, max)
      const hits = db
        .select({ rowid })
        .from(PartTable)
        .where(
          and(
            gt(rowid, cursor),
            lte(rowid, end),
            sql`(instr(${PartTable.data}, ';base64,') > 0 OR length(CAST(${PartTable.data} AS BLOB)) >= ${AttachmentBlob.TOOL_OUTPUT_EXTERNALIZE_BYTES})`,
          ),
        )
        .orderBy(asc(rowid))
        .all()
      for (const hit of hits) {
        const row = db
          .select({ id: PartTable.id, raw: sql<string>`${PartTable.data}` })
          .from(PartTable)
          .where(eq(rowid, hit.rowid))
          .get()
        const next = row ? externalizeRow(row.raw, input.root) : undefined
        if (row && next)
          db.update(PartTable)
            .set({ data: sql`${JSON.stringify(next)}` })
            .where(and(eq(PartTable.id, row.id), sql`${PartTable.data} = ${row.raw}`))
            .run()
        cursor = hit.rowid
        // Checked after the row, not before: the window scan alone can exceed the
        // budget, and every batch must still move the cursor forward.
        if (performance.now() - started >= input.budgetMs) return true
      }
      cursor = end
    } while (performance.now() - started < input.budgetMs)
    return true
  } finally {
    if (cursor !== state.cursor) db.update(State).set({ cursor }).where(eq(State.version, VERSION)).run()
  }
}

const jobs = new WeakMap<Client, { timer?: ReturnType<typeof setTimeout>; stopped: boolean }>()

export function startAttachmentBlobMigration(db: Client, root?: string) {
  if (jobs.has(db)) return
  try {
    if (!db.select().from(State).where(eq(State.version, VERSION)).get()) return
  } catch (error) {
    log.warn("attachment blob migration unavailable", { error: String(error) })
    return
  }
  const job: { timer?: ReturnType<typeof setTimeout>; stopped: boolean } = { stopped: false }
  jobs.set(db, job)
  const schedule = (delay: number) => {
    if (job.stopped) return
    job.timer = setTimeout(run, delay)
    job.timer.unref()
  }
  const run = () => {
    job.timer = undefined
    if (job.stopped) return
    const started = performance.now()
    try {
      if (migrateBatch(db, { budgetMs: 200, root })) {
        // ~20% duty cycle: decoding and writing one large row cannot be preempted.
        schedule(Math.max(100, Math.ceil((performance.now() - started) * 4)))
        return
      }
      log.info("inline media moved to blob store")
      jobs.delete(db)
    } catch (error) {
      log.warn("attachment blob migration paused", { error: String(error) })
      schedule(60_000)
    }
  }
  schedule(5_000)
}

export function stopAttachmentBlobMigration(db: Client) {
  const job = jobs.get(db)
  if (!job) return
  job.stopped = true
  if (job.timer !== undefined) clearTimeout(job.timer)
  jobs.delete(db)
}
