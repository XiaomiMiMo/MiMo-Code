import { Slug } from "@mimo-ai/shared/util/slug"
import path from "path"
import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { Decimal } from "decimal.js"
import z from "zod"
import { type ProviderMetadata, type LanguageModelUsage } from "ai"
import { Flag } from "../flag/flag"
import { InstallationVersion } from "../installation/version"

import { Database, NotFoundError, eq, and, gte, isNull, desc, like, inArray, lt } from "../storage"
import { SyncEvent } from "../sync"
import type { SQL } from "../storage"
import { PartTable, SessionTable, MessageTable } from "./session.sql"
import { InboxTable } from "../inbox/inbox.sql"
import { monotonicFactory } from "ulid"
import { ExecutionOwnership } from "./execution-ownership"
import * as QueueSync from "../inbox/sync"
import { ActorRegistryTable } from "../actor/actor.sql"
import { ProjectTable } from "../project/project.sql"
import { Storage } from "@/storage"
import { Log } from "../util"
import { updateSchema } from "../util/update-schema"
import { MessageV2 } from "./message-v2"
import { externalizePartMedia } from "./media-store"
import { SessionRunState } from "./run-state"
import { Instance } from "../project/instance"
import { InstanceState } from "@/effect"
import { Snapshot } from "@/snapshot"
import { ProjectID } from "../project/schema"
import { WorkspaceID } from "../control-plane/schema"
import { SessionID, MessageID, PartID } from "./schema"

import type { Provider } from "@/provider"
import { Permission } from "@/permission"
import { forwardRef } from "@/permission/permission-forward-ref"
import { Global } from "@/global"
import { ActorRegistry } from "@/actor/registry"
import { Effect, Layer, Option, Context, Semaphore } from "effect"

const log = Log.create({ service: "session" })

const parentTitlePrefix = "New session - "
const childTitlePrefix = "Child session - "
const promptLocks = new Map<SessionID, Semaphore.Semaphore>()

function promptLock(sessionID: SessionID) {
  const current = promptLocks.get(sessionID)
  if (current) return current
  const next = Semaphore.makeUnsafe(1)
  promptLocks.set(sessionID, next)
  return next
}

export function isDefaultTitle(title: string) {
  return new RegExp(
    `^(${parentTitlePrefix}|${childTitlePrefix})\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$`,
  ).test(title)
}

type SessionRow = typeof SessionTable.$inferSelect

// Columns of the "brief" list view. It leaves out the per-session JSON payloads:
// `prompt` holds the full system prompt (tens of KB per session), and listing every
// session with it blocks this process for the whole read and serialization.
const briefColumns = {
  id: SessionTable.id,
  slug: SessionTable.slug,
  project_id: SessionTable.project_id,
  workspace_id: SessionTable.workspace_id,
  directory: SessionTable.directory,
  parent_id: SessionTable.parent_id,
  context_from: SessionTable.context_from,
  context_watermark: SessionTable.context_watermark,
  title: SessionTable.title,
  title_source: SessionTable.title_source,
  title_revision: SessionTable.title_revision,
  version: SessionTable.version,
  summary_additions: SessionTable.summary_additions,
  summary_deletions: SessionTable.summary_deletions,
  summary_files: SessionTable.summary_files,
  time_created: SessionTable.time_created,
  time_updated: SessionTable.time_updated,
  time_compacting: SessionTable.time_compacting,
  time_archived: SessionTable.time_archived,
}
type BriefRow = Pick<SessionRow, keyof typeof briefColumns>

function fromBriefRow(row: BriefRow) {
  const summary =
    row.summary_additions !== null || row.summary_deletions !== null || row.summary_files !== null
      ? {
          additions: row.summary_additions ?? 0,
          deletions: row.summary_deletions ?? 0,
          files: row.summary_files ?? 0,
        }
      : undefined
  return {
    id: row.id,
    slug: row.slug,
    projectID: row.project_id,
    workspaceID: row.workspace_id ?? undefined,
    directory: row.directory,
    parentID: row.parent_id ?? undefined,
    contextFrom: row.context_from ?? undefined,
    contextWatermark: row.context_watermark ?? undefined,
    title: row.title,
    titleSource: row.title_source,
    titleRevision: row.title_revision,
    version: row.version,
    summary,
    time: {
      created: row.time_created,
      updated: row.time_updated,
      compacting: row.time_compacting ?? undefined,
      archived: row.time_archived ?? undefined,
    },
  }
}

export function fromRow(row: SessionRow): Info {
  const base = fromBriefRow(row)
  const revert = row.revert ?? undefined
  return {
    ...base,
    summary: base.summary ? { ...base.summary, diffs: row.summary_diffs ?? undefined } : undefined,
    revert,
    permission: row.permission ?? undefined,
    prompt: row.prompt ? PromptConfig.parse(row.prompt) : undefined,
  }
}

export function toRow(info: Info) {
  return {
    id: info.id,
    project_id: info.projectID,
    workspace_id: info.workspaceID,
    parent_id: info.parentID,
    context_from: info.contextFrom,
    context_watermark: info.contextWatermark,
    slug: info.slug,
    directory: info.directory,
    title: info.title || "Untitled",
    // Legacy imports/events have no provenance: protect their nonempty title.
    title_source: info.titleSource ?? (info.title ? "user" : "fallback"),
    title_revision: info.titleRevision ?? 0,
    version: info.version,
    summary_additions: info.summary?.additions,
    summary_deletions: info.summary?.deletions,
    summary_files: info.summary?.files,
    summary_diffs: info.summary?.diffs,
    revert: info.revert ?? null,
    permission: info.permission,
    prompt: info.prompt ?? null,
    time_created: info.time.created,
    time_updated: info.time.updated,
    time_compacting: info.time.compacting,
    time_archived: info.time.archived,
  }
}

function getForkedTitle(title: string): string {
  const match = title.match(/^(.+) \(fork #(\d+)\)$/)
  if (match) {
    const base = match[1]
    const num = parseInt(match[2], 10)
    return `${base} (fork #${num + 1})`
  }
  return `${title} (fork #1)`
}

export const PromptConfig = z.object({
  system: z.string().optional(),
  systemMode: z.enum(["append", "replace-agent"]).default("append"),
  harness: z.enum(["auto", "codex", "default"]),
})
export type PromptConfig = z.output<typeof PromptConfig>

export const Info = z
  .object({
    id: SessionID.zod,
    slug: z.string(),
    projectID: ProjectID.zod,
    workspaceID: WorkspaceID.zod.optional(),
    directory: z.string(),
    parentID: SessionID.zod.optional(),
    contextFrom: SessionID.zod.optional(),
    contextWatermark: MessageID.zod.optional(),
    summary: z
      .object({
        additions: z.number(),
        deletions: z.number(),
        files: z.number(),
        diffs: Snapshot.FileDiff.array().optional(),
      })
      .optional(),
    title: z.string(),
    titleSource: z.enum(["fallback", "generated", "user"]),
    titleRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    version: z.string(),
    time: z.object({
      created: z.number(),
      updated: z.number(),
      compacting: z.number().optional(),
      archived: z.number().optional(),
    }),
    permission: Permission.Ruleset.zod.optional(),
    prompt: PromptConfig.optional(),
    revert: z
      .object({
        messageID: MessageID.zod,
        partID: PartID.zod.optional(),
        snapshot: z.string().optional(),
        diff: z.string().optional(),
      })
      .optional(),
  })
  .meta({
    ref: "Session",
  })
export type Info = z.output<typeof Info>

export const ProjectInfo = z
  .object({
    id: ProjectID.zod,
    name: z.string().optional(),
    worktree: z.string(),
  })
  .meta({
    ref: "ProjectSummary",
  })
export type ProjectInfo = z.output<typeof ProjectInfo>

export const GlobalInfo = Info.extend({
  project: ProjectInfo.nullable(),
}).meta({
  ref: "GlobalSession",
})
export type GlobalInfo = z.output<typeof GlobalInfo>

export const ManualTitle = z.string().trim().min(1).transform(value => Array.from(value).slice(0, 80).join(""))

// Host-supplied ids also name the session's memory directory, so they must match the
// engine's own payload (26 base62 characters) rather than only the `ses` prefix.
const SUPPLIED_SESSION_ID = /^ses_[0-9A-Za-z]{26}$/

export const CreateInput = z
  .object({
    // The bound stays on the input side of the pipe: a `.refine` on SessionID.zod is lost to OpenAPI.
    id: z
      .string()
      .regex(SUPPLIED_SESSION_ID, "Session id must be `ses_` followed by 26 base62 characters")
      .pipe(SessionID.zod)
      .optional(),
    parentID: SessionID.zod.optional(),
    contextFrom: SessionID.zod.optional(),
    contextWatermark: MessageID.zod.optional(),
    title: ManualTitle.optional(),
    permission: Info.shape.permission,
    workspaceID: WorkspaceID.zod.optional(),
  })
  .optional()
export type CreateInput = z.output<typeof CreateInput>

export const ForkInput = z.object({ sessionID: SessionID.zod, messageID: MessageID.zod.optional(), title: ManualTitle.optional() })
export const GetInput = SessionID.zod
export const ChildrenInput = SessionID.zod
export const RemoveInput = SessionID.zod
export const TitleSnapshot = z.object({
  sessionID: SessionID.zod,
  title: z.string(),
  titleSource: Info.shape.titleSource,
  titleRevision: Info.shape.titleRevision,
}).meta({ ref: "TitleSnapshot" })
export type TitleSnapshot = z.infer<typeof TitleSnapshot>

/**
 * Session-level diff stats and the snapshot pair they were taken from, kept in one record
 * (`session_diff_record`) so a reader never pairs stats with another write's range.
 *
 * Ownership is split across three keys so readers never race with writers:
 * - `session_diff`: legacy bare `FileDiff[]` mirror for older engines (standalone CLI, embedded
 *   desktop engine, rollbacks), written only by `writeDiffRecord` and older engines.
 * - `session_diff_record`: authoritative `{ diffs, range, mirror }`, written exclusively by
 *   `writeDiffRecord` so a concurrent read can never clobber a newer `range`.
 * - `session_diff_cache`: read-side stats-only cache for legacy patched `session_diff` files,
 *   keyed by `stat(session_diff)` so subsequent switches never re-parse hundred-MB legacy files.
 */
export interface SnapshotRange {
  readonly from: string
  readonly to: string
}

export interface DiffRecord {
  readonly diffs: Snapshot.FileDiff[]
  readonly range?: SnapshotRange
  readonly mirror?: Storage.Stat
  readonly legacyPatched?: boolean
}

export function decodeDiffRecord(value: unknown): DiffRecord {
  if (Array.isArray(value)) return { diffs: value as Snapshot.FileDiff[] }
  if (!value || typeof value !== "object") return { diffs: [] }
  const record = value as {
    diffs?: unknown
    range?: { from?: unknown; to?: unknown }
    mirror?: { mtimeMs?: unknown; size?: unknown; ino?: unknown }
    legacyPatched?: unknown
  }
  const diffs = Array.isArray(record.diffs) ? (record.diffs as Snapshot.FileDiff[]) : []
  const from = record.range?.from
  const to = record.range?.to
  const range = typeof from === "string" && typeof to === "string" ? { from, to } : undefined
  const mtimeMs = record.mirror?.mtimeMs
  const size = record.mirror?.size
  const ino = record.mirror?.ino
  const mirror =
    typeof mtimeMs === "number" && typeof size === "number" && typeof ino === "number"
      ? { mtimeMs, size, ino }
      : undefined
  const legacyPatched = record.legacyPatched === true ? true : undefined
  return {
    diffs,
    ...(range ? { range } : {}),
    ...(mirror ? { mirror } : {}),
    ...(legacyPatched ? { legacyPatched } : {}),
  }
}

const sameStat = (a: Storage.Stat | undefined, b: Storage.Stat | undefined) =>
  Boolean(a && b && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino)

export const readDiffRecord = Effect.fnUntraced(function* (
  storage: Storage.Interface,
  sessionID: SessionID,
  opts?: { patches?: boolean; maxLegacyPatchBytes?: number },
) {
  const maxLegacyBytes = opts?.maxLegacyPatchBytes ?? Snapshot.MAX_PATCH_BYTES
  const record = yield* storage.read<unknown>(["session_diff_record", sessionID]).pipe(Effect.option)
  const legacyStat = yield* storage.stat(["session_diff", sessionID]).pipe(Effect.option)

  if (Option.isSome(record)) {
    const current = decodeDiffRecord(record.value)
    // Without a matching mirror we cannot confirm both files came from the same write, so drop
    // `range` rather than recomputing patches from a potentially stale snapshot pair.
    if (Option.isNone(legacyStat)) return { diffs: current.diffs }
    if (sameStat(current.mirror, legacyStat.value)) return current
  }

  if (Option.isNone(legacyStat)) return { diffs: [] }
  const before = legacyStat.value

  const cache = yield* storage.read<unknown>(["session_diff_cache", sessionID]).pipe(Effect.option)
  if (Option.isSome(cache)) {
    const cached = decodeDiffRecord(cache.value)
    if (sameStat(cached.mirror, before)) {
      if (opts?.patches && cached.legacyPatched && before && before.size <= maxLegacyBytes) {
        const legacy = yield* storage.read<unknown>(["session_diff", sessionID]).pipe(Effect.option)
        if (Option.isSome(legacy)) return { ...decodeDiffRecord(legacy.value), legacyPatched: true }
      }
      return cached
    }
  }

  const legacy = yield* storage.read<unknown>(["session_diff", sessionID]).pipe(Effect.option)
  if (Option.isNone(legacy)) return { diffs: [] }
  const mirror = decodeDiffRecord(legacy.value)
  const hadPatches = mirror.diffs.some((d) => typeof d.patch === "string" && d.patch.length > 0)
  const stats = hadPatches ? mirror.diffs.map((d) => (d.patch ? { ...d, patch: "" } : d)) : mirror.diffs

  // Cache stats-only into session_diff_cache (never touching session_diff or session_diff_record)
  // only for legacy patched files whose stat stayed stable across the read.
  if (hadPatches && before) {
    const after = yield* storage.stat(["session_diff", sessionID]).pipe(Effect.option)
    if (Option.isSome(after) && sameStat(before, after.value)) {
      const cached: DiffRecord = {
        diffs: stats,
        mirror: before,
        legacyPatched: true,
      }
      yield* storage.write(["session_diff_cache", sessionID], cached).pipe(Effect.ignore)
    }
  }

  if (opts?.patches && hadPatches && (!before || before.size <= maxLegacyBytes)) {
    return { ...mirror, legacyPatched: true }
  }
  return { diffs: stats, ...(hadPatches ? { legacyPatched: true } : {}) }
})

export const writeDiffRecord = Effect.fnUntraced(function* (
  storage: Storage.Interface,
  sessionID: SessionID,
  record: DiffRecord,
) {
  // Mirror atomically and capture the stat from our own temp file before rename, so a concurrent
  // writer cannot sneak in and get its stat stamped onto this record. Skip writing the record if
  // the mirror write fails so the two keys do not diverge on error.
  yield* Effect.gen(function* () {
    const mirror = yield* storage.writeWithStat(["session_diff", sessionID], record.diffs)
    yield* storage.write(["session_diff_record", sessionID], { ...record, ...(mirror ? { mirror } : {}) })
  }).pipe(Effect.ignore)
})

export const TitleConflict = z.object({ name: z.literal("TitleConflictError"), data: z.object({ current: TitleSnapshot }) })
export class TitleRevisionError extends Error { override readonly name = "TitleRevisionError" }
export class TitleConflictError extends Error {
  override readonly name = "TitleConflictError"
  constructor(readonly current: TitleSnapshot) { super("Title changed by another writer") }
  toObject() { return { name: this.name, data: { current: this.current } } }
}
export const IdConflict = z.object({ name: z.literal("SessionIdConflictError"), data: z.object({ sessionID: SessionID.zod }) })
export class IdConflictError extends Error {
  override readonly name = "SessionIdConflictError"
  constructor(readonly sessionID: SessionID) { super(`Session ${sessionID} already exists`) }
  toObject() { return { name: this.name, data: { sessionID: this.sessionID } } }
}
export const SetTitleInput = z.object({ sessionID: SessionID.zod, title: ManualTitle, expectedRevision: Info.shape.titleRevision }).strict()
export type SetTitleInput = z.infer<typeof SetTitleInput>
export type AutoTitleInput = SetTitleInput & { source?: "fallback" | "generated" }

export function titleSnapshot(info: Info): TitleSnapshot {
  return { sessionID: info.id, title: info.title, titleSource: info.titleSource, titleRevision: info.titleRevision }
}

// The read, arbitration, projection and optional event log share this immediate
// transaction. No process-local mutex can arbitrate a second SQLite connection.
export function writeTitle(input: SetTitleInput, source: "user" | "fallback" | "generated", mode: "initial" | "machine" = "initial"): TitleSnapshot | false {
  const parsed = SetTitleInput.parse(input)
  return Database.transaction((db) => {
    const row = db.select().from(SessionTable).where(eq(SessionTable.id, parsed.sessionID)).get()
    if (!row) throw new NotFoundError({ message: `Session not found: ${parsed.sessionID}` })
    const current = titleSnapshot(fromRow(row))
    if (source === "user") {
      if (parsed.expectedRevision > current.titleRevision) throw new TitleRevisionError("expectedRevision is in the future")
      if (parsed.expectedRevision < current.titleRevision && current.titleSource === "user") throw new TitleConflictError(current)
    } else if (current.titleSource === "user" || (mode === "initial" && current.titleSource !== "fallback") || parsed.expectedRevision !== current.titleRevision) return false
    // Revision zero is uninitialized; the first fallback commit records completion even for identical text.
    if (((source === "fallback" && current.titleRevision > 0) || mode === "machine") && current.title === parsed.title) return false
    if (current.titleRevision === Number.MAX_SAFE_INTEGER) throw new RangeError("Title revision exhausted")
    const next = { ...current, title: parsed.title, titleSource: source, titleRevision: current.titleRevision + 1 }
    SyncEvent.run(Event.Updated, {
      sessionID: parsed.sessionID,
      previousRevision: current.titleRevision,
      info: { title: next.title, titleSource: next.titleSource, titleRevision: next.titleRevision },
    })
    return next
  }, { behavior: "immediate" })
}
export const SetArchivedInput = z.object({ sessionID: SessionID.zod, time: z.number().optional() })
export const SetPermissionInput = z.object({ sessionID: SessionID.zod, permission: Permission.Ruleset.zod })
export const SetRevertInput = z.object({
  sessionID: SessionID.zod,
  revert: Info.shape.revert,
  summary: Info.shape.summary,
})
export const MessagesInput = z.object({ sessionID: SessionID.zod, limit: z.number().optional() })

// v1 is replay-only. Its already accepted but provenance-less titles are
// conservatively protected. New commands may only emit the revisioned v2 event.
export const LegacyUpdated = SyncEvent.define({
  type: "session.updated", version: 1, aggregate: "sessionID",
  schema: z.object({ sessionID: SessionID.zod, info: updateSchema(Info.omit({ titleSource: true, titleRevision: true })).extend({ time: updateSchema(Info.shape.time).optional() }) }),
})

export const Event = {
  Created: SyncEvent.define({
    type: "session.created",
    version: 1,
    aggregate: "sessionID",
    schema: z.object({
      sessionID: SessionID.zod,
      info: Info,
    }),
  }),
  Updated: SyncEvent.define({
    type: "session.updated",
    version: 2,
    aggregate: "sessionID",
    schema: z.object({
      sessionID: SessionID.zod,
      previousRevision: Info.shape.titleRevision.optional(),
      info: updateSchema(Info).extend({
        time: updateSchema(Info.shape.time).optional(),
      }),
    }),
    busSchema: z.object({
      sessionID: SessionID.zod,
      info: Info,
    }),
  }),
  Deleted: SyncEvent.define({
    type: "session.deleted",
    version: 1,
    aggregate: "sessionID",
    schema: z.object({
      sessionID: SessionID.zod,
      info: Info,
    }),
  }),
  Diff: BusEvent.define(
    "session.diff",
    z.object({
      sessionID: SessionID.zod,
      diff: Snapshot.FileDiff.array(),
    }),
  ),
  Error: BusEvent.define(
    "session.error",
    z.object({
      sessionID: SessionID.zod.optional(),
      // z.lazy defers access to break circular dep: session → message-v2 → provider → plugin → session
      error: z.lazy(() => MessageV2.Assistant.shape.error),
    }),
  ),
  RetryAttempt: BusEvent.define(
    "session.retry.attempt",
    z.object({
      sessionID: SessionID.zod,
      messageID: z.string(),
      attempt: z.number().int().min(1),
      phaseAttempt: z.number().int().min(1),
      // 0 means persistent retry with no fixed attempt cap.
      maxAttempts: z.number().int().min(0),
      phase: z.enum(["request", "stream"]),
      kind: z.enum(["network", "rate_limit", "server", "stream", "unknown", "terminal"]),
      scope: z.enum(["request", "live-step", "max-candidate", "max-judge"]),
      reason: z.string(),
      nextDelayMs: z.number().int().nonnegative(),
      hostCode: z.string().optional(),
    }),
  ),
  TryBestDetected: BusEvent.define(
    "session.try_best.detected",
    z.object({
      sessionID: SessionID.zod,
      agentID: z.string().optional(),
      providerID: z.string(),
      modelID: z.string(),
      reason: z.enum(["edit_repeat", "bash_retry", "action_streak"]),
      evidence: z.object({
        tool: z.string(),
        path: z.string().optional(),
        command: z.string().optional(),
        count: z.number().int().positive(),
        similarity: z.number().min(0).max(1).optional(),
        action: z.enum(["edit", "verify"]).optional(),
      }),
    }),
  ),
}

export function plan(input: { slug: string; time: { created: number } }) {
  const base = Instance.project.vcs
    ? path.join(Instance.worktree, ".mimocode", "plans")
    : path.join(Global.Path.data, "plans")
  return path.join(base, [input.time.created, input.slug].join("-") + ".md")
}

export const getUsage = (input: { model: Provider.Model; usage: LanguageModelUsage; metadata?: ProviderMetadata }) => {
  const safe = (value: number) => {
    if (!Number.isFinite(value)) return 0
    return value
  }
  const inputTokens = safe(input.usage.inputTokens ?? 0)
  const outputTokens = safe(input.usage.outputTokens ?? 0)
  const reasoningTokens = safe(input.usage.outputTokenDetails?.reasoningTokens ?? input.usage.reasoningTokens ?? 0)

  const cacheReadInputTokens = safe(
    input.usage.inputTokenDetails?.cacheReadTokens ?? input.usage.cachedInputTokens ?? 0,
  )
  const cacheWriteInputTokens = safe(
    Number(
      input.usage.inputTokenDetails?.cacheWriteTokens ??
        input.metadata?.["anthropic"]?.["cacheCreationInputTokens"] ??
        // google-vertex-anthropic returns metadata under "vertex" key
        // (AnthropicMessagesLanguageModel custom provider key from 'vertex.anthropic.messages')
        input.metadata?.["vertex"]?.["cacheCreationInputTokens"] ??
        // @ts-expect-error
        input.metadata?.["bedrock"]?.["usage"]?.["cacheWriteInputTokens"] ??
        // @ts-expect-error
        input.metadata?.["venice"]?.["usage"]?.["cacheCreationInputTokens"] ??
        0,
    ),
  )

  // AI SDK v6 normalized inputTokens to include cached tokens across all providers
  // (including Anthropic/Bedrock which previously excluded them). Always subtract cache
  // tokens to get the non-cached input count for separate cost calculation.
  const adjustedInputTokens = safe(inputTokens - cacheReadInputTokens - cacheWriteInputTokens)

  const total = input.usage.totalTokens

  const tokens = {
    total,
    input: adjustedInputTokens,
    output: safe(outputTokens - reasoningTokens),
    reasoning: reasoningTokens,
    cache: {
      write: cacheWriteInputTokens,
      read: cacheReadInputTokens,
    },
  }

  const costInfo =
    input.model.cost?.experimentalOver200K && tokens.input + tokens.cache.read > 200_000
      ? input.model.cost.experimentalOver200K
      : input.model.cost
  return {
    cost: safe(
      new Decimal(0)
        .add(new Decimal(tokens.input).mul(costInfo?.input ?? 0).div(1_000_000))
        .add(new Decimal(tokens.output).mul(costInfo?.output ?? 0).div(1_000_000))
        .add(new Decimal(tokens.cache.read).mul(costInfo?.cache?.read ?? 0).div(1_000_000))
        .add(new Decimal(tokens.cache.write).mul(costInfo?.cache?.write ?? 0).div(1_000_000))
        // TODO: update models.dev to have better pricing model, for now:
        // charge reasoning tokens at the same rate as output tokens
        .add(new Decimal(tokens.reasoning).mul(costInfo?.output ?? 0).div(1_000_000))
        .toNumber(),
    ),
    tokens,
  }
}

export class BusyError extends Error {
  constructor(public readonly sessionID: string) {
    super(`Session ${sessionID} is busy`)
  }
}

export interface Interface {
  readonly create: (input?: {
    id?: SessionID
    parentID?: SessionID
    contextFrom?: SessionID
    contextWatermark?: MessageID
    title?: string
    permission?: Permission.Ruleset
    workspaceID?: WorkspaceID
  }) => Effect.Effect<Info>
  readonly fork: (input: { sessionID: SessionID; messageID?: MessageID }) => Effect.Effect<Info>
  readonly touch: (sessionID: SessionID) => Effect.Effect<void>
  readonly get: (id: SessionID) => Effect.Effect<Info>
  readonly setTitle: (input: SetTitleInput) => Effect.Effect<TitleSnapshot>
  readonly setTitleIfDefault: (input: AutoTitleInput) => Effect.Effect<boolean>
  readonly setGeneratedTitle: (input: SetTitleInput) => Effect.Effect<TitleSnapshot | false>
  readonly setArchived: (input: { sessionID: SessionID; time?: number }) => Effect.Effect<void>
  readonly setPermission: (input: { sessionID: SessionID; permission: Permission.Ruleset }) => Effect.Effect<void>
  readonly resolvePrompt: (input: {
    sessionID: SessionID
    fallback?: Partial<PromptConfig>
  }) => Effect.Effect<PromptConfig>
  readonly setRevert: (input: {
    sessionID: SessionID
    revert: Info["revert"]
    summary: Info["summary"]
  }) => Effect.Effect<void>
  readonly clearRevert: (sessionID: SessionID) => Effect.Effect<void>
  readonly setSummary: (input: { sessionID: SessionID; summary: Info["summary"] }) => Effect.Effect<void>
  readonly diff: (sessionID: SessionID) => Effect.Effect<Snapshot.FileDiff[]>
  readonly messages: (input: {
    sessionID: SessionID
    limit?: number
    /**
     * Slice selector.
     * `undefined` (default) returns the main-agent slice only.
     * `"main"` is equivalent to `undefined`.
     * `"*"` returns every message in the session, regardless of slice
     * (export / stats / cross-slice diagnostic paths only —
     * almost no production caller wants this).
     * Any other string returns the slice owned by that subagent actor
     * (`agent_id = <id>`).
     */
    agentID?: string
    mediaMode?: MessageV2.MediaMode
  }) => Effect.Effect<MessageV2.WithParts[]>
  readonly children: (parentID: SessionID, options?: { visible?: boolean }) => Effect.Effect<Info[]>
  readonly remove: (sessionID: SessionID) => Effect.Effect<void>
  readonly updateMessage: <T extends MessageV2.Info>(msg: T) => Effect.Effect<T>
  readonly removeMessage: (input: { sessionID: SessionID; messageID: MessageID }) => Effect.Effect<MessageID>
  readonly removePart: (input: { sessionID: SessionID; messageID: MessageID; partID: PartID }) => Effect.Effect<PartID>
  readonly getPart: (input: {
    sessionID: SessionID
    messageID: MessageID
    partID: PartID
  }) => Effect.Effect<MessageV2.Part | undefined>
  readonly updatePart: <T extends MessageV2.Part>(part: T) => Effect.Effect<T>
  readonly mutateToolPart: (
    input: { sessionID: SessionID; messageID: MessageID; partID: PartID },
    update: (part: MessageV2.ToolPart | undefined) => MessageV2.ToolPart | undefined,
  ) => Effect.Effect<MessageV2.ToolPart | undefined>
  readonly updatePartDelta: (input: {
    sessionID: SessionID
    messageID: MessageID
    partID: PartID
    field: string
    delta: string
  }) => Effect.Effect<void>
  /** Finds the first message matching the predicate, searching newest-first.
   *
   * Slice contract: `options.agentID` defaults to `"main"` (mirrors `messages()`).
   * Pass `"*"` for cross-slice lookup. */
  readonly findMessage: (
    sessionID: SessionID,
    predicate: (msg: MessageV2.WithParts) => boolean,
    options?: { agentID?: string },
  ) => Effect.Effect<Option.Option<MessageV2.WithParts>>
  readonly lastMainMessageID: (sessionID: SessionID) => Effect.Effect<MessageID | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Session") {}

type Patch = Omit<z.infer<typeof Event.Updated.schema>["info"], "title" | "titleSource" | "titleRevision">

const db = <T>(fn: (d: Parameters<typeof Database.use>[0] extends (trx: infer D) => any ? D : never) => T) =>
  Effect.sync(() => Database.use(fn))

export const layer: Layer.Layer<Service, never, Bus.Service | Storage.Service | ActorRegistry.Service | SessionRunState.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const storage = yield* Storage.Service
    const actorReg = yield* ActorRegistry.Service
    const runs = yield* SessionRunState.Service

    const createNext = Effect.fn("Session.createNext")(function* (input: {
      id?: SessionID
      title?: string
      parentID?: SessionID
      contextFrom?: SessionID
      contextWatermark?: MessageID
      workspaceID?: WorkspaceID
      directory: string
      permission?: Permission.Ruleset
      prompt?: PromptConfig
    }) {
      const ctx = yield* InstanceState.context
      // Rows are inserted without a conflict clause; fail with the id rather than a
      // raw primary-key error from the projection.
      if (input.id) {
        const taken = yield* db((d) => d.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, input.id!)).get())
        if (taken) throw new IdConflictError(input.id)
      }
      const result: Info = {
        id: SessionID.descending(input.id),
        slug: Slug.create(),
        version: InstallationVersion,
        projectID: ctx.project.id,
        directory: input.directory,
        workspaceID: input.workspaceID,
        parentID: input.parentID,
        contextFrom: input.contextFrom,
        contextWatermark: input.contextWatermark,
        title: input.title === undefined ? "Untitled" : ManualTitle.parse(input.title),
        titleSource: input.title !== undefined ? "user" : "fallback",
        titleRevision: 0,
        permission: input.permission,
        prompt: input.prompt,
        time: {
          created: Date.now(),
          updated: Date.now(),
        },
      }
      log.info("created", result)

      yield* Effect.sync(() => SyncEvent.run(Event.Created, { sessionID: result.id, info: result }))

      yield* actorReg.register({
        sessionID: result.id,
        actorID: "main",
        mode: "main",
        parentActorID: undefined,
        agent: "main",
        description: "main agent",
        contextMode: "full",
        contextWatermark: undefined,
        background: false,
        lifecycle: "persistent",
        tools: "INHERIT",
      }).pipe(Effect.ignore)

      if (!Flag.MIMOCODE_EXPERIMENTAL_WORKSPACES) {
        // This only exist for backwards compatibility. We should not be
        // manually publishing this event; it is a sync event now
        yield* bus.publish(Event.Updated, {
          sessionID: result.id,
          info: result,
        })
      }

      return result
    })

    const get = Effect.fn("Session.get")(function* (id: SessionID) {
      const row = yield* db((d) => d.select().from(SessionTable).where(eq(SessionTable.id, id)).get())
      if (!row) throw new NotFoundError({ message: `Session not found: ${id}` })
      return fromRow(row)
    })

    const children = Effect.fn("Session.children")(function* (parentID: SessionID, options?: { visible?: boolean }) {
      const rows = yield* db((d) =>
        d
          .select()
          .from(SessionTable)
          .where(and(eq(SessionTable.parent_id, parentID)))
          .all(),
      )
      if (!options?.visible) return rows.map(fromRow)
      if (!rows.length) return []
      // visible: only children a user should see in session lists. Peer actors
      // register under the child session with actor_id === session id. Subagent
      // hosts (checkpoint writer, fork-query and isolated workflow attempts) are
      // omitted from this list, as are children without an actor row.
      //
      // ⚠️This filter is NOT the render prohibition. Being absent here means
      // "not offered in a list"; what may never be RENDERED is narrower and
      // lives in session/visibility.ts (runtime-spawned agent hosts only, so the
      // ask fork above is listed nowhere but is still renderable).
      const peerRows = yield* db((d) =>
        d
          .select({ session_id: ActorRegistryTable.session_id })
          .from(ActorRegistryTable)
          .where(and(inArray(ActorRegistryTable.session_id, rows.map((r) => r.id)), eq(ActorRegistryTable.mode, "peer")))
          .all(),
      )
      const peers = new Set(peerRows.map((r) => r.session_id))
      return rows.filter((r) => peers.has(r.id)).map(fromRow)
    })

    const removeUnlocked: Interface["remove"] = Effect.fnUntraced(function* (sessionID: SessionID) {
      try {
        const session = yield* get(sessionID)
        const kids = yield* children(sessionID)
        for (const child of kids) {
          yield* remove(child.id)
        }

        // `remove` needs to work in all cases, such as a broken
        // sessions that run cleanup. In certain cases these will
        // run without any instance state, so we need to turn off
        // publishing of events in that case
        const hasInstance = yield* InstanceState.directory.pipe(
          Effect.as(true),
          Effect.catchCause(() => Effect.succeed(false)),
        )

        yield* Effect.sync(() => {
          SyncEvent.run(Event.Deleted, { sessionID, info: session }, { publish: hasInstance })
          SyncEvent.remove(sessionID)
          // Drop this session's published parent-grant snapshot. ask() populates
          // it process-wide on every call (before the needsAsk short-circuit), so
          // without this the map grows one entry per session for the life of the
          // process. Cleared here — the removal point — since a deleted session
          // can no longer have background children that need to inherit from it.
          forwardRef.clearParentGrants(sessionID)
          promptLocks.delete(sessionID)
        })
        yield* storage.remove(["session_diff", sessionID]).pipe(Effect.ignore)
        yield* storage.remove(["session_diff_record", sessionID]).pipe(Effect.ignore)
        yield* storage.remove(["session_diff_cache", sessionID]).pipe(Effect.ignore)
        // uncommitted-hint episode state is process-local; drop it when the session dies.
        yield* Effect.promise(async () => {
          try {
            const mod = await import("./prompt/uncommitted-hint")
            mod.clearAllHintStateForSession(sessionID)
          } catch { /* best-effort */ }
        }).pipe(Effect.ignore)
      } catch (e) {
        log.error(e)
      }
    })

    const remove: Interface["remove"] = Effect.fnUntraced(function* (sessionID: SessionID) {
      yield* promptLock(sessionID).withPermits(1)(removeUnlocked(sessionID))
    })

    const updateMessage = <T extends MessageV2.Info>(msg: T): Effect.Effect<T> =>
      Effect.gen(function* () {
        yield* Effect.sync(() => SyncEvent.run(MessageV2.Event.Updated, { sessionID: msg.sessionID, info: msg }))
        return msg
      }).pipe(Effect.withSpan("Session.updateMessage"))

    const mutateToolPart: Interface["mutateToolPart"] = (input, update) => Effect.sync(() =>
      Database.transaction((db) => {
        const row = db.select().from(PartTable).where(eq(PartTable.id, input.partID)).get()
        if (row && (row.session_id !== input.sessionID || row.message_id !== input.messageID || row.data.type !== "tool")) {
          throw new Error("Tool part identity mismatch")
        }
        const current = row ? MessageV2.ToolPart.parse({ ...row.data, id: row.id, messageID: row.message_id, sessionID: row.session_id }) : undefined
        const next = update(current)
        if (!next) return
        if (next.id !== input.partID || next.sessionID !== input.sessionID || next.messageID !== input.messageID ||
          (current && current.callID !== next.callID)) throw new Error("Tool part identity changed")
        if (current?.execution === "started") next.execution = "started"
        if (current?.metadata?.providerExecuted) next.metadata = { ...next.metadata, providerExecuted: true }
        if (current && (current.state.status === "completed" || current.state.status === "error") &&
          next.state.status !== current.state.status) next.state = current.state
        const externalized = externalizePartMedia(next)
        SyncEvent.run(MessageV2.Event.PartUpdated, { sessionID: input.sessionID, part: structuredClone(externalized), time: Date.now() })
        const committed = db.select().from(PartTable).where(eq(PartTable.id, input.partID)).get()
        if (!committed || committed.session_id !== input.sessionID || committed.message_id !== input.messageID) {
          throw new Error("Tool part was not persisted")
        }
        const saved = MessageV2.ToolPart.parse({ ...committed.data, id: committed.id, messageID: committed.message_id, sessionID: committed.session_id })
        if (saved.execution !== next.execution || saved.callID !== next.callID) throw new Error("Tool execution boundary was not persisted")
        return saved
      }, { behavior: "immediate" }),
    )

    const updatePart = <T extends MessageV2.Part>(part: T): Effect.Effect<T> =>
      Effect.gen(function* () {
        const prepared = externalizePartMedia(part)
        if (prepared.type === "tool") {
          const saved = yield* mutateToolPart({ sessionID: prepared.sessionID, messageID: prepared.messageID, partID: prepared.id }, (current) => ({
            ...prepared,
            execution: current?.execution === "started" ? "started" : undefined,
          }))
          return saved as T
        }
        yield* Effect.sync(() =>
          SyncEvent.run(MessageV2.Event.PartUpdated, {
            sessionID: prepared.sessionID,
            part: structuredClone(prepared),
            time: Date.now(),
          }),
        )
        return prepared
      }).pipe(Effect.withSpan("Session.updatePart"))

    const getPart: Interface["getPart"] = Effect.fn("Session.getPart")(function* (input) {
      const row = Database.use((db) =>
        db
          .select()
          .from(PartTable)
          .where(
            and(
              eq(PartTable.session_id, input.sessionID),
              eq(PartTable.message_id, input.messageID),
              eq(PartTable.id, input.partID),
            ),
          )
          .get(),
      )
      if (!row) return
      return {
        ...row.data,
        id: row.id,
        sessionID: row.session_id,
        messageID: row.message_id,
      } as MessageV2.Part
    })

    const create = Effect.fn("Session.create")(function* (input?: {
      id?: SessionID
      parentID?: SessionID
      contextFrom?: SessionID
      contextWatermark?: MessageID
      title?: string
      // In-process only (deliberately NOT on the public CreateInput / HTTP body,
      // where it would collide with the route's `directory` query selector). Set
      // once at creation by an in-process caller — e.g. spawnPeer placing a child
      // session in its own worktree dir. Defaults to the current instance dir.
      directory?: string
      permission?: Permission.Ruleset
      workspaceID?: WorkspaceID
    }) {
      const directory = input?.directory ?? (yield* InstanceState.directory)
      const workspace = yield* InstanceState.workspaceID
      return yield* createNext({
        id: input?.id,
        parentID: input?.parentID,
        contextFrom: input?.contextFrom,
        contextWatermark: input?.contextWatermark,
        directory,
        title: input?.title,
        permission: input?.permission,
        prompt: input?.parentID ? (yield* get(input.parentID)).prompt : undefined,
        workspaceID: workspace,
      })
    })

    const fork = Effect.fn("Session.fork")(function* (input: z.output<typeof ForkInput>) {
      const directory = yield* InstanceState.directory
      const original = yield* get(input.sessionID)
      const title = input.title === undefined ? getForkedTitle(original.title) : ManualTitle.parse(input.title)
      const session = yield* createNext({
        directory,
        workspaceID: original.workspaceID,
        title,
        prompt: original.prompt,
      })
      const idleByAgent = new Map<string, boolean>()
      const sourceMsgs = Array.from(MessageV2.stream(input.sessionID, { agentID: "*" }))
      for (const agentID of new Set(sourceMsgs.map((msg) => msg.info.agentID ?? "main"))) {
        const idle = yield* runs.assertNotBusy(input.sessionID, agentID).pipe(
          Effect.match({ onFailure: () => false, onSuccess: () => true }),
        )
        idleByAgent.set(agentID, idle)
      }
      yield* Effect.sync(() => Database.transaction((tx) => {
        // Copy in the order the model saw the source: still-queued inputs are
        // hidden from the body and appended at the end in acceptance order,
        // consumed inputs sit in front of the assistant message that first read
        // them. The clone then needs no inbox records — its raw id order is
        // already the rendered one.
        const all = Array.from(MessageV2.stream(input.sessionID, { agentID: "*" })).reverse()
        const receipts = tx.select().from(InboxTable)
          .where(eq(InboxTable.receiver_session_id, input.sessionID)).all()
        // Consumed receipts count as owned so their inputs stay visible; the
        // still-queued ones are hidden by the same rule the model uses.
        const body = MessageV2.renderedOrder(all, receipts, input.sessionID, new Set(
          receipts.filter((row) => row.consumed).map((row) => row.id),
        ), (messageID) => MessageV2.get({ sessionID: input.sessionID, messageID }))
        const bodyIDs = new Set(body.map((msg) => msg.info.id))
        const queuedIDs = receipts
          .filter((row) => row.input_message_id && !bodyIDs.has(row.input_message_id) &&
            (row.state === "accepted" || (row.state === "claimed" && !row.consumed)))
          .map((row) => row.input_message_id!)
        const tail = queuedIDs
          .map((id) => all.find((msg) => msg.info.id === id))
          .filter((msg): msg is MessageV2.WithParts => msg !== undefined)
        const sequence = [...body, ...tail]
        let copied = sequence
        if (input.messageID) {
          const cutoff = sequence.findIndex((msg) => msg.info.id === input.messageID)
          if (cutoff < 0) throw new NotFoundError({ message: `Message not found: ${input.messageID}` })
          copied = sequence.slice(0, cutoff)
        }
        const idMap = new Map(copied.map((msg) => [msg.info.id, MessageID.ascending()]))
        const now = Date.now()
        let created = 0
        for (const msg of copied) {
          // Reads sort by time_created before id, so creation time must not
          // decrease along the rendered order.
          created = Math.max(created, msg.info.time.created)
          const info = { ...msg.info, sessionID: session.id, id: idMap.get(msg.info.id)!, time: { ...msg.info.time, created } }
          if (info.role !== "user") {
            info.parentID = idMap.get(info.parentID) ?? info.parentID
          }
          SyncEvent.run(MessageV2.Event.Updated, { sessionID: session.id, info })
          for (const part of msg.parts) {
            let preparedPart: MessageV2.Part
            try {
              preparedPart = externalizePartMedia(part)
            } catch (err) {
              if (part.type === "file") {
                preparedPart = {
                  id: part.id,
                  sessionID: part.sessionID,
                  messageID: part.messageID,
                  type: "text",
                  synthetic: true,
                  text: err instanceof Error ? err.message : String(err),
                }
              } else {
                throw err
              }
            }
            const copy = {
              ...structuredClone(preparedPart),
              id: PartID.ascending(),
              messageID: info.id,
              sessionID: session.id,
            }
            if (copy.type === "tool") {
              const source = tx.select().from(PartTable).where(eq(PartTable.id, part.id)).get()
              if (source) {
                const latest = MessageV2.ToolPart.parse({ ...source.data, id: source.id, sessionID: source.session_id, messageID: source.message_id })
                if (latest.sessionID === part.sessionID && latest.messageID === part.messageID && latest.callID === copy.callID) {
                  const idle = idleByAgent.get(msg.info.agentID ?? "main") ?? true
                  copy.execution = latest.execution === "started" || idle ? latest.execution : undefined
                  if (latest.metadata?.providerExecuted) copy.metadata = { ...copy.metadata, providerExecuted: true }
                  if (latest.state.status === "completed" || latest.state.status === "error") copy.state = latest.state
                }
              }
            }
            SyncEvent.run(MessageV2.Event.PartUpdated, {
              sessionID: session.id,
              part: copy,
              time: now,
            })
          }
        }
        QueueSync.snapshot(session.id)
      }, { behavior: "immediate" })).pipe(Effect.catchCause((cause) =>
        remove(session.id).pipe(Effect.andThen(Effect.failCause(cause))),
      ))
      return session
    })

    const patch = (sessionID: SessionID, info: Patch) =>
      Effect.sync(() => SyncEvent.run(Event.Updated, { sessionID, info }))

    const touch = Effect.fn("Session.touch")(function* (sessionID: SessionID) {
      yield* patch(sessionID, { time: { updated: Date.now() } })
    })

    const setTitle = (input: SetTitleInput) => Effect.sync(() => writeTitle(input, "user") as TitleSnapshot)

    const setGeneratedTitle = (input: SetTitleInput) => Effect.sync(() => writeTitle(input, "generated", "machine"))

    const setTitleIfDefault = (input: AutoTitleInput) => Effect.sync(() => {
      const { source = "generated", ...command } = input
      return writeTitle(command, source) !== false
    })

    const setArchived = Effect.fn("Session.setArchived")(function* (input: { sessionID: SessionID; time?: number }) {
      yield* patch(input.sessionID, { time: { archived: input.time } })
    })

    const setPermission = Effect.fn("Session.setPermission")(function* (input: {
      sessionID: SessionID
      permission: Permission.Ruleset
    }) {
      yield* patch(input.sessionID, { permission: input.permission, time: { updated: Date.now() } })
    })

    const resolvePrompt = Effect.fn("Session.resolvePrompt")(function (input: {
      sessionID: SessionID
      fallback?: Partial<PromptConfig>
    }) {
      return promptLock(input.sessionID).withPermits(1)(
        Effect.gen(function* () {
          const session = yield* get(input.sessionID)
          if (session.prompt) return session.prompt
          const firstUser = (yield* messages({ sessionID: input.sessionID })).find(
            (message) =>
              message.info.role === "user" &&
              message.parts.some((part) => !("synthetic" in part) || !part.synthetic),
          )
          if (firstUser?.info.role === "user") {
            const prompt: PromptConfig = {
              system: firstUser.info.system,
              systemMode: firstUser.info.systemMode ?? "append",
              harness: firstUser.info.harness ?? "auto",
            }
            if (input.fallback) yield* patch(input.sessionID, { prompt })
            return prompt
          }
          if (input.fallback) {
            const prompt: PromptConfig = {
              system: input.fallback.system,
              systemMode: input.fallback.systemMode ?? "append",
              harness: input.fallback.harness ?? "auto",
            }
            yield* patch(input.sessionID, { prompt })
            return prompt
          }
          return {
            systemMode: "append",
            harness: "auto",
          } satisfies PromptConfig
        }),
      )
    })

    const setRevert = Effect.fn("Session.setRevert")(function* (input: {
      sessionID: SessionID
      revert: Info["revert"]
      summary: Info["summary"]
    }) {
      yield* patch(input.sessionID, { summary: input.summary, time: { updated: Date.now() }, revert: input.revert })
    })

    const clearRevert = Effect.fn("Session.clearRevert")(function* (sessionID: SessionID) {
      yield* patch(sessionID, { time: { updated: Date.now() }, revert: null })
    })

    const setSummary = Effect.fn("Session.setSummary")(function* (input: {
      sessionID: SessionID
      summary: Info["summary"]
    }) {
      yield* patch(input.sessionID, { time: { updated: Date.now() }, summary: input.summary })
    })

    const diff = Effect.fn("Session.diff")(function* (sessionID: SessionID) {
      return (yield* readDiffRecord(storage, sessionID)).diffs.map((d) => (d.patch ? { ...d, patch: "" } : d))
    })

    const messages = Effect.fn("Session.messages")(function* (input: {
      sessionID: SessionID
      limit?: number
      agentID?: string
      mediaMode?: MessageV2.MediaMode
    }) {
      if (input.limit) {
        return MessageV2.page({
          sessionID: input.sessionID,
          limit: input.limit,
          agentID: input.agentID,
          mediaMode: input.mediaMode,
        }).items
      }
      return Array.from(MessageV2.stream(input.sessionID, { agentID: input.agentID, mediaMode: input.mediaMode })).reverse()
    })

    const removeMessage = Effect.fn("Session.removeMessage")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
    }) {
      yield* Effect.sync(() =>
        SyncEvent.run(MessageV2.Event.Removed, {
          sessionID: input.sessionID,
          messageID: input.messageID,
        }),
      )
      return input.messageID
    })

    const removePart = Effect.fn("Session.removePart")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
      partID: PartID
    }) {
      yield* Effect.sync(() =>
        SyncEvent.run(MessageV2.Event.PartRemoved, {
          sessionID: input.sessionID,
          messageID: input.messageID,
          partID: input.partID,
        }),
      )
      return input.partID
    })

    const updatePartDelta = Effect.fnUntraced(function* (input: {
      sessionID: SessionID
      messageID: MessageID
      partID: PartID
      field: string
      delta: string
    }) {
      yield* bus.publish(MessageV2.Event.PartDelta, input)
    })

    /** Finds the first message matching the predicate, searching newest-first.
     *
     * Slice contract: `options.agentID` defaults to `"main"` (mirrors `messages()`).
     * Pass `"*"` for cross-slice lookup. */
    const findMessage = Effect.fn("Session.findMessage")(function* (
      sessionID: SessionID,
      predicate: (msg: MessageV2.WithParts) => boolean,
      options?: { agentID?: string },
    ) {
      for (const item of MessageV2.stream(sessionID, { agentID: options?.agentID })) {
        if (predicate(item)) return Option.some(item)
      }
      return Option.none<MessageV2.WithParts>()
    })

    const lastMainMessageID = Effect.fn("Session.lastMainMessageID")(function* (sessionID: SessionID) {
      const row = yield* db((d) =>
        d
          .select({ id: MessageTable.id })
          .from(MessageTable)
          .where(and(eq(MessageTable.session_id, sessionID), eq(MessageTable.agent_id, "main")))
          .orderBy(desc(MessageTable.id))
          .limit(1)
          .get(),
      )
      return row?.id
    })

    return Service.of({
      create,
      fork,
      touch,
      get,
      setTitle,
      setTitleIfDefault,
      setGeneratedTitle,
      setArchived,
      setPermission,
      resolvePrompt,
      setRevert,
      clearRevert,
      setSummary,
      diff,
      messages,
      children,
      remove,
      updateMessage,
      removeMessage,
      removePart,
      updatePart,
      mutateToolPart,
      getPart,
      updatePartDelta,
      findMessage,
      lastMainMessageID,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(SessionRunState.defaultLayer),
  Layer.provide(ActorRegistry.defaultLayer),
  Layer.provide(Bus.layer),
  Layer.provide(Storage.defaultLayer),
)

export function* list(input?: {
  directory?: string
  workspaceID?: WorkspaceID
  roots?: boolean
  start?: number
  search?: string
  limit?: number
}) {
  const project = Instance.project
  const conditions = [eq(SessionTable.project_id, project.id)]

  if (input?.workspaceID) {
    conditions.push(eq(SessionTable.workspace_id, input.workspaceID))
  }
  if (!Flag.MIMOCODE_EXPERIMENTAL_WORKSPACES) {
    if (input?.directory) {
      conditions.push(eq(SessionTable.directory, input.directory))
    }
  }
  if (input?.roots) {
    conditions.push(isNull(SessionTable.parent_id))
  }
  if (input?.start) {
    conditions.push(gte(SessionTable.time_updated, input.start))
  }
  if (input?.search) {
    conditions.push(like(SessionTable.title, `%${input.search}%`))
  }

  const limit = input?.limit ?? 100

  const rows = Database.use((db) =>
    db
      .select()
      .from(SessionTable)
      .where(and(...conditions))
      .orderBy(desc(SessionTable.time_updated))
      .limit(limit)
      .all(),
  )
  for (const row of rows) {
    yield fromRow(row)
  }
}

export function* listGlobal(input?: {
  directory?: string
  roots?: boolean
  start?: number
  cursor?: number
  search?: string
  limit?: number
  archived?: boolean
  // "brief" omits `prompt`, `permission`, `revert` and `summary.diffs`; the default stays full.
  view?: "full" | "brief"
}) {
  const conditions: SQL[] = []

  if (input?.directory) {
    conditions.push(eq(SessionTable.directory, input.directory))
  }
  if (input?.roots) {
    conditions.push(isNull(SessionTable.parent_id))
  }
  if (input?.start) {
    conditions.push(gte(SessionTable.time_updated, input.start))
  }
  if (input?.cursor) {
    conditions.push(lt(SessionTable.time_updated, input.cursor))
  }
  if (input?.search) {
    conditions.push(like(SessionTable.title, `%${input.search}%`))
  }
  if (!input?.archived) {
    conditions.push(isNull(SessionTable.time_archived))
  }

  const limit = input?.limit ?? 100
  const where = conditions.length > 0 ? and(...conditions) : undefined
  const order = [desc(SessionTable.time_updated), desc(SessionTable.id)]

  const sessions: Info[] = Database.use((db) =>
    input?.view === "brief"
      ? db.select(briefColumns).from(SessionTable).where(where).orderBy(...order).limit(limit).all().map(fromBriefRow)
      : db.select().from(SessionTable).where(where).orderBy(...order).limit(limit).all().map(fromRow),
  )

  const ids = [...new Set(sessions.map((session) => session.projectID))]
  const projects = new Map<string, ProjectInfo>()

  if (ids.length > 0) {
    const items = Database.use((db) =>
      db
        .select({ id: ProjectTable.id, name: ProjectTable.name, worktree: ProjectTable.worktree })
        .from(ProjectTable)
        .where(inArray(ProjectTable.id, ids))
        .all(),
    )
    for (const item of items) {
      projects.set(item.id, {
        id: item.id,
        name: item.name ?? undefined,
        worktree: item.worktree,
      })
    }
  }

  for (const session of sessions) {
    const project = projects.get(session.projectID) ?? null
    yield { ...session, project }
  }
}
