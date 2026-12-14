import z from "zod"
import { Effect, Layer, Context } from "effect"
import { Bus } from "@/bus"
import { Snapshot } from "@/snapshot"
import { Storage } from "@/storage"
import * as Session from "./session"
import { MessageV2 } from "./message-v2"
import { SessionID, MessageID } from "./schema"
import { unquoteGitPath } from "../util/git-path"

export interface Interface {
  readonly summarize: (input: { sessionID: SessionID; messageID: MessageID }) => Effect.Effect<void>
  readonly diff: (input: { sessionID: SessionID; messageID?: MessageID }) => Effect.Effect<Snapshot.FileDiff[]>
  readonly computeDiff: (input: {
    messages: MessageV2.WithParts[]
    patches?: boolean
  }) => Effect.Effect<Snapshot.FileDiff[]>
  /** Stores and broadcasts the session-level stats for `messages`, with the snapshot pair they came from. */
  readonly recordSessionDiff: (input: {
    sessionID: SessionID
    messages: MessageV2.WithParts[]
  }) => Effect.Effect<Snapshot.FileDiff[]>
}

/** The snapshot pair a diff over `messages` spans: first step-start to last step-finish. */
export interface SnapshotRange {
  readonly from: string
  readonly to: string
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionSummary") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const snapshot = yield* Snapshot.Service
    const storage = yield* Storage.Service
    const bus = yield* Bus.Service

    const computeDiff = Effect.fn("SessionSummary.computeDiff")(function* (input: {
      messages: MessageV2.WithParts[]
      patches?: boolean
    }) {
      const range = snapshotRange(input.messages)
      if (range) return yield* snapshot.diffFull(range.from, range.to, { patches: input.patches })
      return []
    })

    const recordSessionDiff = Effect.fn("SessionSummary.recordSessionDiff")(function* (input: {
      sessionID: SessionID
      messages: MessageV2.WithParts[]
    }) {
      // Stored and broadcast after every step, so stats only: `diff` computes patches for the
      // recorded pair when asked (revert records a narrower range than the whole session).
      const range = snapshotRange(input.messages)
      const diffs = range ? yield* snapshot.diffFull(range.from, range.to, { patches: false }) : []
      yield* storage.write(["session_diff", input.sessionID], diffs).pipe(Effect.ignore)
      yield* storage.write(["session_diff_range", input.sessionID], range ?? {}).pipe(Effect.ignore)
      yield* bus.publish(Session.Event.Diff, { sessionID: input.sessionID, diff: diffs })
      return diffs
    })

    const summarize = Effect.fn("SessionSummary.summarize")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
    }) {
      const all = yield* sessions.messages({ sessionID: input.sessionID, agentID: "main" })
      if (!all.length) return

      const diffs = yield* recordSessionDiff({ sessionID: input.sessionID, messages: all })
      yield* sessions.setSummary({
        sessionID: input.sessionID,
        summary: {
          additions: diffs.reduce((sum, x) => sum + x.additions, 0),
          deletions: diffs.reduce((sum, x) => sum + x.deletions, 0),
          files: diffs.length,
        },
      })

      const messages = all.filter(
        (m) => m.info.id === input.messageID || (m.info.role === "assistant" && m.info.parentID === input.messageID),
      )
      const target = messages.find((m) => m.info.id === input.messageID)
      if (!target || target.info.role !== "user") return
      const msgDiffs = yield* computeDiff({ messages, patches: false })
      target.info.summary = { ...target.info.summary, diffs: msgDiffs }
      yield* sessions.updateMessage(target.info)
    })

    // Summaries hold stats only; patches are computed on request for the same snapshot pair the
    // stats were taken from (bounded by Snapshot.MAX_PATCH_*). Pruned snapshots compute to nothing,
    // so the stored stats are kept as the answer.
    const withPatches = Effect.fnUntraced(function* (
      stored: Snapshot.FileDiff[] | undefined,
      range: SnapshotRange | undefined,
    ) {
      if (!range) return stored ?? []
      const computed = yield* snapshot.diffFull(range.from, range.to)
      return computed.length > 0 || !stored ? computed : stored
    })

    const diff = Effect.fn("SessionSummary.diff")(function* (input: { sessionID: SessionID; messageID?: MessageID }) {
      if (input.messageID) {
        const all = yield* sessions.messages({ sessionID: input.sessionID, agentID: "*" })
        const target = all.find((item) => item.info.id === input.messageID)
        if (!target || target.info.role !== "user") return []
        const stored = target.info.summary?.diffs
        const diffs =
          stored && !lacksPatches(stored)
            ? stored
            : yield* withPatches(
                stored,
                snapshotRange(
                  all.filter(
                    (item) =>
                      item.info.id === input.messageID ||
                      (item.info.role === "assistant" && item.info.parentID === input.messageID),
                  ),
                ),
              )
        return diffs.map((item) => ({ ...item, file: unquoteGitPath(item.file) }))
      }
      const stored = yield* storage
        .read<Snapshot.FileDiff[]>(["session_diff", input.sessionID])
        .pipe(Effect.catch(() => Effect.succeed([] as Snapshot.FileDiff[])))
      if (lacksPatches(stored)) {
        const recorded = yield* storage
          .read<Partial<SnapshotRange>>(["session_diff_range", input.sessionID])
          .pipe(Effect.catch(() => Effect.succeed({} as Partial<SnapshotRange>)))
        const range =
          typeof recorded.from === "string" && typeof recorded.to === "string"
            ? { from: recorded.from, to: recorded.to }
            : undefined
        return (yield* withPatches(stored, range)).map((item) => ({ ...item, file: unquoteGitPath(item.file) }))
      }
      const next = stored.map((item) => {
        const file = unquoteGitPath(item.file)
        if (file === item.file) return item
        return { ...item, file }
      })
      const changed = next.some((item, i) => item.file !== stored[i]?.file)
      if (changed) yield* storage.write(["session_diff", input.sessionID], next).pipe(Effect.ignore)
      return next
    })

    return Service.of({ summarize, diff, computeDiff, recordSessionDiff })
  }),
)

export function snapshotRange(messages: readonly MessageV2.WithParts[]): SnapshotRange | undefined {
  let from: string | undefined
  let to: string | undefined
  for (const item of messages) {
    if (!from) {
      for (const part of item.parts) {
        if (part.type === "step-start" && part.snapshot) {
          from = part.snapshot
          break
        }
      }
    }
    for (const part of item.parts) {
      if (part.type === "step-finish" && part.snapshot) to = part.snapshot
    }
  }
  return from && to ? { from, to } : undefined
}

/** Stats-only entries: a text change recorded without its patch. */
function lacksPatches(diffs: readonly Snapshot.FileDiff[]): boolean {
  return diffs.some((item) => item.patch === "" && item.additions + item.deletions > 0)
}

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(Session.defaultLayer),
    Layer.provide(Snapshot.defaultLayer),
    Layer.provide(Storage.defaultLayer),
    Layer.provide(Bus.layer),
  ),
)

export const DiffInput = z.object({
  sessionID: SessionID.zod,
  messageID: MessageID.zod.optional(),
})

export * as SessionSummary from "./summary"
