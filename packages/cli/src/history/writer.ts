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

type Job = { type: "upsert"; part: MessageV2.Part; time: number } | { type: "delete"; partID: string }

type PreparedWrite =
  | { type: "delete"; partID: string }
  | {
      type: "upsert"
      part: MessageV2.Part
      projectID: string
      extracted: Extracted
      time: number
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
        const pending = new Map<string, Job>()
        let timer: ReturnType<typeof setTimeout> | undefined
        let disposed = false

        const clearTimer = () => {
          if (timer !== undefined) {
            clearTimeout(timer)
            timer = undefined
          }
        }

        const flushPending = () => {
          clearTimer()
          if (pending.size === 0 || Database.isSuspended()) return
          const jobs = [...pending.values()]
          pending.clear()
          commitBatch(jobs, resolver)
        }

        const schedule = (delayMs: number) => {
          if (disposed) return
          if (delayMs === 0) {
            clearTimer()
            timer = setTimeout(flushPending, 0)
            timer.unref()
            return
          }
          if (timer !== undefined) return
          timer = setTimeout(flushPending, delayMs)
          timer.unref()
        }

        const enqueue = (partID: string, job: Job, immediate: boolean) => {
          if (disposed) return
          pending.set(partID, job)
          if (immediate || pending.size >= MAX_BATCH) {
            schedule(0)
            return
          }
          schedule(DEBOUNCE_MS)
        }

        yield* bus.subscribeCallback(MessageV2.Event.PartUpdated, (evt) => {
          enqueue(
            evt.properties.part.id,
            { type: "upsert", part: evt.properties.part, time: evt.properties.time },
            false,
          )
        })
        yield* bus.subscribeCallback(MessageV2.Event.PartRemoved, (evt) => {
          enqueue(evt.properties.partID, { type: "delete", partID: evt.properties.partID }, true)
        })

        const removeBeforeClose = Database.onBeforeClose(flushPending)
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            disposed = true
            removeBeforeClose()
            flushPending()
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

function prepareJob(job: Job, resolver: Resolver): PreparedWrite {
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

function commitBatch(jobs: readonly Job[], resolver: Resolver) {
  const prepared: PreparedWrite[] = []
  for (const job of jobs) {
    try {
      prepared.push(prepareJob(job, resolver))
    } catch (error) {
      log.warn("prepare failed", { error: String(error) })
    }
  }
  if (prepared.length === 0) return

  try {
    writeBatchTransaction(prepared)
  } catch (error) {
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
          return
        } catch (retryError) {
          log.warn("write failed after recovery", { error: String(retryError) })
          return
        }
      }
      log.warn("write failed", {
        error: String(error),
        recovery: HistoryFtsHealStatus[result.status],
        recoveryError: result.status === HistoryFtsHealStatus.Failed ? String(result.error) : undefined,
      })
      return
    }

    if (prepared.length === 1) {
      log.warn("write failed", { error: String(error) })
      return
    }
    // Non-corruption batch failure: isolate per item so healthy siblings still commit.
    for (const item of prepared) {
      try {
        writeBatchTransaction([item])
      } catch (itemError) {
        log.warn("write failed", { error: String(itemError) })
      }
    }
  }
}
