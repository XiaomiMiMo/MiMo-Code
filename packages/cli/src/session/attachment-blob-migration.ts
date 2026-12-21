import fs from "node:fs"
import path from "node:path"
import { and, asc, eq, gt, sql } from "drizzle-orm"
import type { Database } from "../storage"
import { PartTable } from "./session.sql"
import { AttachmentBlob } from "./attachment-blob"
import { Log } from "../util"

/**
 * One-shot background move of inline base64 media in existing `part` rows into
 * the blob store (session/attachment-blob.ts). New rows are externalized by the
 * PartUpdated projector; this only catches rows written before it existed.
 *
 * Rows are visited in rowid order, one per immediate transaction, so a live
 * write to the same row is never overwritten with a stale copy. Completion is a
 * marker file next to the blobs: no schema change, and a fresh install that
 * never had inline media finishes on its first (empty) scan.
 */
const log = Log.create({ service: "attachment-blob.migration" })

export const MARKER = ".migrated-v1"

type Client = ReturnType<typeof Database.Client>

export type MigrationState = { cursor: number; moved: number }

/** Migrate rows until `budgetMs` elapses. Returns false once the table is exhausted. */
export function migrateBatch(db: Client, state: MigrationState, input: { budgetMs: number; root?: string }) {
  const started = performance.now()
  const rowid = sql<number>`part.rowid`
  while (performance.now() - started < input.budgetMs) {
    // Locate the next candidate with a plain read (no write lock while scanning
    // past rows without media), then rewrite that one row under an immediate
    // transaction that re-reads it, so a concurrent update is never clobbered.
    const candidate = db
      .select({ rowid })
      .from(PartTable)
      .where(and(gt(rowid, state.cursor), sql`instr(${PartTable.data}, ';base64,') > 0`))
      .orderBy(asc(rowid))
      .limit(1)
      .get()
    if (!candidate) return false
    state.cursor = candidate.rowid
    db.transaction(
      (tx) => {
        const row = tx
          .select({ id: PartTable.id, data: PartTable.data })
          .from(PartTable)
          .where(eq(rowid, candidate.rowid))
          .get()
        if (!row) return
        let changed = false
        const next = AttachmentBlob.mapFiles(row.data, (file) => {
          const moved = AttachmentBlob.externalize(file, input.root)
          if (moved !== file) changed = true
          return moved
        })
        if (!changed) return
        tx.update(PartTable).set({ data: next }).where(eq(PartTable.id, row.id)).run()
        state.moved++
      },
      { behavior: "immediate" },
    )
  }
  return true
}

const jobs = new WeakMap<Client, { timer?: ReturnType<typeof setTimeout>; stopped: boolean }>()

export function startAttachmentBlobMigration(db: Client, root = AttachmentBlob.ROOT) {
  if (jobs.has(db)) return
  const marker = path.join(root, MARKER)
  if (fs.existsSync(marker)) return
  const job: { timer?: ReturnType<typeof setTimeout>; stopped: boolean } = { stopped: false }
  jobs.set(db, job)
  const state: MigrationState = { cursor: 0, moved: 0 }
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
      if (migrateBatch(db, state, { budgetMs: 200, root })) {
        // ~20% duty cycle: base64 decode + file write of one large row cannot be preempted.
        schedule(Math.max(100, Math.ceil((performance.now() - started) * 4)))
        return
      }
      fs.mkdirSync(root, { recursive: true })
      fs.writeFileSync(marker, new Date().toISOString())
      log.info("inline media moved to blob store", { rows: state.moved })
      jobs.delete(db)
    } catch (error) {
      log.warn("attachment blob migration paused", { error: String(error), cursor: state.cursor })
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
