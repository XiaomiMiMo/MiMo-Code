import { Context, Effect, Layer } from "effect"
import { Database } from "../storage"
import { Bus } from "../bus"
import { MessageV2 } from "../session/message-v2"
import { InstanceState } from "../effect"
import { extract, type Extracted } from "./extract"
import { makeResolver, type Resolver } from "./resolve"
import { deleteHistoryRows, upsertHistoryBody } from "./chunk-write"
import { startIndexMigration } from "./migration"
import { getHistoryFtsRecovery, HistoryFtsHealStatus, isHistoryFtsCorruption } from "./recovery"
import { Log } from "../util"

const log = Log.create({ service: "history.writer" })

const DEBOUNCE_MS = 50
const MAX_BATCH = 32
const MAX_BUSY_RETRIES = 3
const BUSY_BACKOFF_MS = 200

function isBusyLockError(error: unknown): boolean {
  const seen = new Set<unknown>()
  let cur: unknown = error
  while (cur != null && !seen.has(cur)) {
    seen.add(cur)
    if (typeof cur === "object") {
      const rec = cur as { code?: unknown; errcode?: unknown; message?: unknown; cause?: unknown }
      if (rec.code === "SQLITE_BUSY" || rec.code === "SQLITE_LOCKED" || rec.errcode === 5 || rec.errcode === 6) {
        return true
      }
      if (typeof rec.message === "string" && /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(rec.message)) {
        return true
      }
      cur = rec.cause
      continue
    }
    if (typeof cur === "string" && /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(cur)) return true
    break
  }
  return false
}

export type WriterJob = { type: "upsert"; part: MessageV2.Part; time: number } | { type: "delete"; partID: string }

type PreparedWrite =
  | { type: "delete"; partID: string }
  | {
      type: "upsert"
      part: MessageV2.Part
      projectID: string
      extracted: Extracted
      time: number
    }

type TimerKind = "none" | "debounce" | "immediate" | "backoff"

export function createWriterScheduler<TJob>(deps: {
  commit: (jobs: readonly TJob[]) => "ok" | "busy"
  canFlush: () => boolean
  canFlushOnClose?: () => boolean
  debounceMs?: number
  maxBatch?: number
  maxBusyRetries?: number
  busyBackoffMs?: number
  onDropBusy?: (count: number) => void
}) {
  const debounceMs = deps.debounceMs ?? DEBOUNCE_MS
  const maxBatch = deps.maxBatch ?? MAX_BATCH
  const maxBusyRetries = deps.maxBusyRetries ?? MAX_BUSY_RETRIES
  const busyBackoffMs = deps.busyBackoffMs ?? BUSY_BACKOFF_MS
  const canFlushOnClose = deps.canFlushOnClose ?? deps.canFlush

  const pending = new Map<string, TJob>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let timerKind: TimerKind = "none"
  let busyAttempt = 0
  let disposed = false

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
      timerKind = "none"
    }
  }

  const schedule = (delayMs: number, kind: Exclude<TimerKind, "none">) => {
    if (disposed) return
    // Never let incoming streaming bursts or deletes preempt an active busy-backoff timer.
    if (timerKind === "backoff" && kind !== "backoff") return
    if (kind === "immediate") {
      if (timerKind === "immediate") return
      clearTimer()
      timerKind = "immediate"
      timer = setTimeout(() => flush({ drainAll: false, allowReschedule: true }), 0)
      timer.unref()
      return
    }
    if (kind === "debounce") {
      if (timer !== undefined) return
      timerKind = "debounce"
      timer = setTimeout(() => flush({ drainAll: false, allowReschedule: true }), delayMs)
      timer.unref()
      return
    }
    clearTimer()
    timerKind = "backoff"
    timer = setTimeout(() => flush({ drainAll: false, allowReschedule: true }), delayMs)
    timer.unref()
  }

  const flush = (opts: { drainAll?: boolean; allowReschedule?: boolean; closing?: boolean } = {}) => {
    const drainAll = opts.drainAll === true
    const allowReschedule = opts.allowReschedule !== false
    const allowed = opts.closing ? canFlushOnClose() : deps.canFlush()
    clearTimer()
    if (pending.size === 0 || !allowed) return
    const batchEntries: Array<[string, TJob]> = []
    for (const entry of pending.entries()) {
      batchEntries.push(entry)
      if (!drainAll && batchEntries.length >= maxBatch) break
    }
    for (const [partID] of batchEntries) pending.delete(partID)

    const outcome = deps.commit(batchEntries.map(([, job]) => job))
    if (outcome === "busy") {
      busyAttempt++
      if (allowReschedule && !disposed && busyAttempt <= maxBusyRetries) {
        // Put un-superseded jobs back so a transient lock does not fan out into MAX_BATCH
        // serial busy_timeout waits (~160s) on the event loop.
        for (const [partID, job] of batchEntries) {
          if (!pending.has(partID)) pending.set(partID, job)
        }
        schedule(busyBackoffMs * 2 ** (busyAttempt - 1), "backoff")
        return
      }
      busyAttempt = 0
      deps.onDropBusy?.(batchEntries.length)
      return
    }
    busyAttempt = 0

    if (pending.size > 0 && allowReschedule && !disposed) {
      schedule(0, "immediate")
    }
  }

  const enqueue = (partID: string, job: TJob, immediate: boolean) => {
    if (disposed) return
    pending.set(partID, job)
    if (immediate || pending.size >= maxBatch) {
      schedule(0, "immediate")
      return
    }
    schedule(debounceMs, "debounce")
  }

  const onBeforeClose = () => {
    // Best-effort single drain while DB is open; never arm a retry timer or reopen a closed DB.
    flush({ drainAll: true, allowReschedule: false, closing: true })
  }

  const onResume = () => {
    if (pending.size === 0 || disposed) return
    busyAttempt = 0
    clearTimer()
    schedule(0, "immediate")
  }

  const dispose = () => {
    disposed = true
    flush({ drainAll: true, allowReschedule: false, closing: true })
  }

  return {
    enqueue,
    flush,
    onBeforeClose,
    onResume,
    dispose,
    pendingSize: () => pending.size,
    activeTimerKind: () => timerKind,
  }
}

export interface Interface {
  readonly init: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/History.Writer") {}

export const layer: Layer.Layer<Service, never, Bus.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service

    const state = yield* InstanceState.make<{ started: boolean }>(
      Effect.fn("History.Writer.state")(function* (_ctx) {
        const resolver = makeResolver()
        const scheduler = createWriterScheduler<WriterJob>({
          commit: (jobs) => commitBatch(jobs, resolver),
          // Normal and onResume flushes must allow lazy Database.Client() open after Client.reset().
          canFlush: () => !Database.isSuspended(),
          // Close/dispose must never reopen an already-closed handle.
          canFlushOnClose: () => !Database.isSuspended() && Database.Client.isLoaded(),
          onDropBusy: (count) => log.warn("write batch dropped after repeated busy locks", { count }),
        })

        yield* bus.subscribeCallback(MessageV2.Event.PartUpdated, (evt) => {
          scheduler.enqueue(
            evt.properties.part.id,
            { type: "upsert", part: evt.properties.part, time: evt.properties.time },
            false,
          )
        })
        yield* bus.subscribeCallback(MessageV2.Event.PartRemoved, (evt) => {
          scheduler.enqueue(evt.properties.partID, { type: "delete", partID: evt.properties.partID }, true)
        })

        const removeBeforeClose = Database.onBeforeClose(scheduler.onBeforeClose)
        const removeOnResume = Database.onResume(scheduler.onResume)
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            removeBeforeClose()
            removeOnResume()
            scheduler.dispose()
          }),
        )

        return { started: true }
      }),
    )

    return Service.of({
      init: Effect.fn("History.Writer.init")(function* () {
        yield* InstanceState.get(state)
      }),
    })
  }),
)

function prepareJob(job: WriterJob, resolver: Resolver): PreparedWrite {
  if (job.type === "delete") return { type: "delete", partID: job.partID }
  const part = job.part
  const role = Effect.runSync(resolver.role(part.messageID))
  const summary = Effect.runSync(resolver.summary(part.messageID))
  const extracted = extract(part, role, { summary })
  if (!extracted) return { type: "delete", partID: part.id }
  const projectID = Effect.runSync(resolver.projectID(part.sessionID))
  return { type: "upsert", part, projectID, extracted, time: job.time }
}

function applyPrepared(tx: Database.TxOrDb, item: PreparedWrite) {
  if (item.type === "delete") {
    deleteHistoryRows(tx, item.partID)
    return
  }
  // Preview budget is applied in extract() on original text (D7).
  upsertHistoryBody(tx, {
    part_id: item.part.id,
    session_id: item.part.sessionID,
    message_id: item.part.messageID,
    project_id: item.projectID,
    kind: item.extracted.kind,
    tool_name: item.extracted.tool_name,
    body: item.extracted.body,
    body_idx: item.extracted.body_idx,
    time_created: item.time,
  })
}

function writeBatchTransaction(items: readonly PreparedWrite[]) {
  Database.transaction(
    (tx) => {
      for (const item of items) applyPrepared(tx, item)
    },
    { behavior: "immediate" },
  )
}

export function commitBatch(jobs: readonly WriterJob[], resolver: Resolver): "ok" | "busy" {
  const prepared: PreparedWrite[] = []
  for (const job of jobs) {
    try {
      prepared.push(prepareJob(job, resolver))
    } catch (error) {
      if (isBusyLockError(error)) return "busy"
      log.warn("prepare failed", { error: String(error) })
    }
  }
  if (prepared.length === 0) return "ok"

  try {
    writeBatchTransaction(prepared)
    return "ok"
  } catch (error) {
    if (isBusyLockError(error)) {
      return "busy"
    }
    if (isHistoryFtsCorruption(error)) {
      const db = Database.Client()
      const result = getHistoryFtsRecovery(db, { onScheduleMigration: startIndexMigration }).recover(db, error)
      if (result.healed) {
        log.warn("history fts index recovered", {
          status: HistoryFtsHealStatus[result.status],
          rows: "rows" in result ? result.rows : undefined,
        })
        try {
          writeBatchTransaction(prepared)
          return "ok"
        } catch (retryError) {
          if (isBusyLockError(retryError)) return "busy"
          log.warn("write failed after recovery", { error: String(retryError) })
          return "ok"
        }
      }
      log.warn("write failed", {
        error: String(error),
        recovery: HistoryFtsHealStatus[result.status],
        recoveryError: result.status === HistoryFtsHealStatus.Failed ? String(result.error) : undefined,
      })
      return "ok"
    }

    if (prepared.length === 1) {
      log.warn("write failed", { error: String(error) })
      return "ok"
    }
    // Non-corruption, non-lock batch failure: isolate per item so healthy siblings still commit.
    for (const item of prepared) {
      try {
        writeBatchTransaction([item])
      } catch (itemError) {
        if (isBusyLockError(itemError)) return "busy"
        log.warn("write failed", { error: String(itemError) })
      }
    }
    return "ok"
  }
}
