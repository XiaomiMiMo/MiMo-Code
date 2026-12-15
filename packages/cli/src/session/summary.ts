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
  /** Stats by default (every `patch` is ""); `patches: true` fills in patch text. */
  readonly diff: (input: {
    sessionID: SessionID
    messageID?: MessageID
    patches?: boolean
  }) => Effect.Effect<Snapshot.FileDiff[]>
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
export type SnapshotRange = Session.SnapshotRange

export function diffTotals(diffs: readonly Snapshot.FileDiff[]) {
  return {
    additions: diffs.reduce((sum, x) => sum + x.additions, 0),
    deletions: diffs.reduce((sum, x) => sum + x.deletions, 0),
    files: diffs.length,
  }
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
      const record: Session.DiffRecord = range ? { diffs, range } : { diffs }
      yield* Session.writeDiffRecord(storage, input.sessionID, record)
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
        summary: diffTotals(diffs),
      })

      const messages = all.filter(
        (m) => m.info.id === input.messageID || (m.info.role === "assistant" && m.info.parentID === input.messageID),
      )
      const target = messages.find((m) => m.info.id === input.messageID)
      if (!target || target.info.role !== "user") return
      // A session's first turn spans the same snapshot pair as the whole session: reuse its stats.
      const whole = snapshotRange(all)
      const own = snapshotRange(messages)
      const msgDiffs =
        whole && own && whole.from === own.from && whole.to === own.to
          ? diffs
          : yield* computeDiff({ messages, patches: false })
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

    const diff = Effect.fn("SessionSummary.diff")(function* (input: {
      sessionID: SessionID
      messageID?: MessageID
      patches?: boolean
    }) {
      // Most callers (TUI sidebar, change lists) only show file / additions / deletions: answer
      // them from the stored stats, without loading messages, taking the snapshot lock or
      // running git. Only an explicit `patches: true` computes patch text.
      const finish = (diffs: Snapshot.FileDiff[]) =>
        diffs.map((item) => {
          const file = unquoteGitPath(item.file)
          const patch = input.patches ? item.patch : ""
          return file === item.file && patch === item.patch ? item : { ...item, file, patch }
        })
      if (input.messageID) {
        const all = yield* sessions.messages({ sessionID: input.sessionID, agentID: "*" })
        const target = all.find((item) => item.info.id === input.messageID)
        if (!target || target.info.role !== "user") return []
        const turn = all.filter(
          (item) =>
            item.info.id === input.messageID ||
            (item.info.role === "assistant" && item.info.parentID === input.messageID),
        )
        const stored = target.info.summary?.diffs
        if (!input.patches) return finish(stored ?? (yield* computeDiff({ messages: turn, patches: false })))
        return finish(stored && !lacksPatches(stored) ? stored : yield* withPatches(stored, snapshotRange(turn)))
      }
      const record = yield* Session.readDiffRecord(storage, input.sessionID, { patches: input.patches })
      const stored = record.diffs
      if (input.patches && lacksPatches(stored)) return finish(yield* withPatches(stored, record.range))
      const unquoted = stored.map((item) => {
        const file = unquoteGitPath(item.file)
        return file === item.file ? item : { ...item, file }
      })
      // Never persist patch text or mutate a legacy patched session_diff when normalizing quoted
      // paths: rewriting a large legacy file here would copy or clobber its patches.
      if (
        unquoted.some((item, i) => item !== stored[i]) &&
        !record.legacyPatched &&
        !unquoted.some((item) => item.patch)
      ) {
        const rewritten: Session.DiffRecord = record.range
          ? { diffs: unquoted, range: record.range }
          : { diffs: unquoted }
        yield* Session.writeDiffRecord(storage, input.sessionID, rewritten)
      }
      return input.patches ? unquoted : unquoted.map((item) => (item.patch ? { ...item, patch: "" } : item))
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
