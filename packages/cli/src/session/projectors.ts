import { NotFoundError, eq, and, inArray, sql, type Database } from "../storage"
import type { MessageID, PartID, SessionID } from "./schema"
import { SyncEvent } from "@/sync"
import * as Session from "./session"
import { MessageV2 } from "./message-v2"
import { AttachmentBlob } from "./attachment-blob"
import { SessionTable, MessageTable, PartTable } from "./session.sql"
import { ActorRegistryTable } from "@/actor/actor.sql"
import { InboxTable } from "@/inbox/inbox.sql"
import { ACTIVITY_COALESCE_MS } from "@/actor/schema"
import { Log } from "../util"

const log = Log.create({ service: "session.projector" })

function foreign(err: unknown) {
  if (typeof err !== "object" || err === null) return false
  if ("code" in err && err.code === "SQLITE_CONSTRAINT_FOREIGNKEY") return true
  return "message" in err && typeof err.message === "string" && err.message.includes("FOREIGN KEY constraint failed")
}

export type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> | null } : T

function grab<T extends object, K1 extends keyof T, X>(
  obj: T,
  field1: K1,
  cb?: (val: NonNullable<T[K1]>) => X,
): X | undefined {
  if (obj == undefined || !(field1 in obj)) return undefined

  const val = obj[field1]
  if (val && typeof val === "object" && cb) {
    return cb(val)
  }
  if (val === undefined) {
    throw new Error(
      "Session update failure: pass `null` to clear a field instead of `undefined`: " + JSON.stringify(obj),
    )
  }
  return val as X | undefined
}

export function toPartialRow(info: DeepPartial<Session.Info>) {
  const obj = {
    id: grab(info, "id"),
    project_id: grab(info, "projectID"),
    workspace_id: grab(info, "workspaceID"),
    parent_id: grab(info, "parentID"),
    context_from: grab(info, "contextFrom"),
    context_watermark: grab(info, "contextWatermark"),
    slug: grab(info, "slug"),
    directory: grab(info, "directory"),
    title: grab(info, "title"),
    title_source: grab(info, "titleSource"),
    title_revision: grab(info, "titleRevision"),
    version: grab(info, "version"),
    summary_additions: grab(info, "summary", (v) => grab(v, "additions")),
    summary_deletions: grab(info, "summary", (v) => grab(v, "deletions")),
    summary_files: grab(info, "summary", (v) => grab(v, "files")),
    summary_diffs: grab(info, "summary", (v) => grab(v, "diffs")),
    revert: grab(info, "revert"),
    permission: grab(info, "permission"),
    prompt: grab(info, "prompt"),
    time_created: grab(info, "time", (v) => grab(v, "created")),
    time_updated: grab(info, "time", (v) => grab(v, "updated")),
    time_compacting: grab(info, "time", (v) => grab(v, "compacting")),
    time_archived: grab(info, "time", (v) => grab(v, "archived")),
  }

  return Object.fromEntries(Object.entries(obj).filter(([_, val]) => val !== undefined))
}

function assertMessageOwner(db: Database.TxOrDb, sessionID: SessionID, messageID: MessageID) {
  const current = db.select({ sessionID: MessageTable.session_id }).from(MessageTable).where(eq(MessageTable.id, messageID)).get()
  if (current && current.sessionID !== sessionID) throw new SyncEvent.ReplayValidationError("Message ID belongs to another session")
}

function assertPartOwner(db: Database.TxOrDb, sessionID: SessionID, messageID: MessageID, partID: PartID) {
  assertMessageOwner(db, sessionID, messageID)
  const current = db.select({ sessionID: PartTable.session_id, messageID: PartTable.message_id }).from(PartTable).where(eq(PartTable.id, partID)).get()
  if (current && (current.sessionID !== sessionID || current.messageID !== messageID))
    throw new SyncEvent.ReplayValidationError("Part ID belongs to another message or session")
}

export default [
  SyncEvent.project(Session.Event.Created, (db, data) => {
    if (data.info.id !== data.sessionID) throw new SyncEvent.ReplayValidationError("Created session ID does not match aggregate")
    db.insert(SessionTable).values(Session.toRow(data.info)).run()
  }),

  SyncEvent.project(Session.LegacyUpdated, (db, data) => {
    if (data.info.id !== undefined && data.info.id !== data.sessionID) throw new SyncEvent.ReplayValidationError("Updated session ID does not match aggregate")
    const current = db.select().from(SessionTable).where(eq(SessionTable.id, data.sessionID)).get()
    if (!current) throw new NotFoundError({ message: `Session not found: ${data.sessionID}` })
    const { title, ...rest } = data.info
    // Schema migration initializes old data at revision zero. Rebuilding the
    // legacy prefix must produce that same baseline before any v2 transition.
    // Once a revisioned title command exists, no v1 title can follow it.
    if (title !== undefined && current.title_revision !== 0) throw new Error("Legacy title event after revisioned title command")
    const values = {
      ...toPartialRow(rest),
      ...(title !== undefined ? { title: title || "Untitled", title_source: "user" as const, title_revision: 0 } : {}),
    }
    // Share-only events from removed cloud sharing have nothing left to write.
    if (Object.keys(values).length === 0) return
    db.update(SessionTable).set(values).where(eq(SessionTable.id, data.sessionID)).run()
  }),

  SyncEvent.project(Session.Event.Updated, (db, data) => {
    if (data.info.id !== undefined && data.info.id !== data.sessionID) throw new SyncEvent.ReplayValidationError("Updated session ID does not match aggregate")
    const info = data.info
    if ("title" in info || "titleSource" in info || "titleRevision" in info) {
      const current = db.select().from(SessionTable).where(eq(SessionTable.id, data.sessionID)).get()
      if (!current) throw new NotFoundError({ message: `Session not found: ${data.sessionID}` })
      const next = Session.TitleSnapshot.parse({ sessionID: data.sessionID, ...info })
      if (data.previousRevision !== current.title_revision || next.titleRevision !== current.title_revision + 1)
        throw new Error("Title event revision mismatch")
      if (current.title_source === "user" && next.titleSource !== "user") throw new Error("Protected title cannot be unlocked")
      if (next.titleSource === "fallback" && current.title_source !== "fallback") throw new Error("Generated title cannot return to fallback")
    } else if (data.previousRevision !== undefined) throw new Error("Title event is missing its snapshot")
    const values = toPartialRow(info)
    // Share-only events from removed cloud sharing have nothing left to write.
    const row = Object.keys(values).length === 0
      ? db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, data.sessionID)).get()
      : db.update(SessionTable).set(values).where(eq(SessionTable.id, data.sessionID)).returning().get()
    if (!row) throw new NotFoundError({ message: `Session not found: ${data.sessionID}` })
  }),

  SyncEvent.project(Session.Event.Deleted, (db, data) => {
    if (data.info.id !== data.sessionID) throw new SyncEvent.ReplayValidationError("Deleted session ID does not match aggregate")
    db.delete(SessionTable).where(eq(SessionTable.id, data.sessionID)).run()
  }),

  SyncEvent.project(MessageV2.Event.Updated, (db, data) => {
    MessageV2.Event.Updated.schema.parse(data)
    if (data.info.sessionID !== data.sessionID) throw new SyncEvent.ReplayValidationError("Message belongs to another session")
    assertMessageOwner(db, data.sessionID, data.info.id)
    const time_created = data.info.time.created
    const { id, sessionID, agentID, ...rest } = data.info

    try {
      db.insert(MessageTable)
        .values({
          id,
          session_id: sessionID,
          agent_id: agentID ?? "main",
          time_created,
          data: rest,
        })
        .onConflictDoUpdate({ target: MessageTable.id, set: { agent_id: agentID ?? "main", data: rest } })
        .run()
    } catch (err) {
      if (!foreign(err)) throw err
      log.warn("ignored late message update", { messageID: id, sessionID })
    }
  }),

  SyncEvent.project(MessageV2.Event.Removed, (db, data) => {
    MessageV2.Event.Removed.schema.parse(data)
    assertMessageOwner(db, data.sessionID, data.messageID)
    db.delete(MessageTable)
      .where(and(eq(MessageTable.id, data.messageID), eq(MessageTable.session_id, data.sessionID)))
      .run()
    db.update(InboxTable)
      .set({ state: "cancelled", outcome: "never_ran" })
      .where(and(
        eq(InboxTable.receiver_session_id, data.sessionID),
        eq(InboxTable.input_message_id, data.messageID),
        inArray(InboxTable.state, ["accepted", "claimed"]),
      ))
      .run()
  }),

  SyncEvent.project(MessageV2.Event.PartRemoved, (db, data) => {
    MessageV2.Event.PartRemoved.schema.parse(data)
    assertPartOwner(db, data.sessionID, data.messageID, data.partID)
    db.delete(PartTable)
      .where(and(eq(PartTable.id, data.partID), eq(PartTable.session_id, data.sessionID)))
      .run()
  }),

  SyncEvent.project(MessageV2.Event.PartUpdated, (db, data, source) => {
    MessageV2.Event.PartUpdated.schema.parse(data)
    if (data.part.sessionID !== data.sessionID) throw new SyncEvent.ReplayValidationError("Part belongs to another session")
    assertPartOwner(db, data.sessionID, data.part.messageID, data.part.id)
    const { id, messageID, sessionID, ...incoming } = data.part
    let rest = incoming
    const current = db.select().from(PartTable).where(eq(PartTable.id, id)).get()
    if (current?.data.type === "tool" && rest.type !== "tool") throw new Error("Tool part type changed")
    if (rest.type === "tool") {
      if (current && (current.session_id !== sessionID || current.message_id !== messageID ||
        current.data.type !== "tool")) throw new Error("Tool part identity mismatch")
      if (source.replay && rest.execution === "not-started") rest.execution = undefined
      if (current) {
        const tool = MessageV2.ToolPart.parse({ ...current.data, id: current.id, sessionID: current.session_id, messageID: current.message_id })
        if (tool.callID !== rest.callID) throw new Error("Tool call identity mismatch")
        if (tool.execution === "started") rest.execution = "started"
        if ((tool.state.status === "completed" || tool.state.status === "error") &&
          (source.replay || rest.state.status !== tool.state.status)) rest.state = tool.state
        if (tool.metadata?.providerExecuted) rest.metadata = { ...rest.metadata, providerExecuted: true }
      }
    }
    // Single writer of part rows and of the published event: once the update is
    // known to land, inline base64 tool-result media leave as a blob reference
    // (user file parts stay inline, see AttachmentBlob.externalizePart), so neither
    // the row nor any subscriber carries the bytes (session/attachment-blob.ts).
    // Writing the blob here replaces writing the same bytes into the row as
    // base64, so the write lock is held no longer than before.
    rest = AttachmentBlob.externalizePart(rest)
    data.part = { ...rest, id, messageID, sessionID }

    try {
      db.insert(PartTable)
        .values({
          id,
          message_id: messageID,
          session_id: sessionID,
          time_created: data.time,
          data: rest,
        })
        .onConflictDoUpdate({ target: PartTable.id, set: { data: rest } })
        .run()
      // Activity heartbeat for actor liveness (actor/schema.ts deriveLiveness).
      // This projector is the single writer of `part` rows, so it is the one
      // place that already fires on every part write — no new hook in the session
      // loop. Sequenced after the insert so activity is recorded only if the part
      // actually landed. `part` carries no agent id (the agent slice lives on
      // `message`), so the owning actor is resolved through the message's primary
      // key; together with session_id that hits actor_registry's PK directly. A
      // 0-row no-op when the session has no registry row, exactly like updateTurn.
      //
      // Coalesced to at most one write per actor per ACTIVITY_COALESCE_MS. The
      // part-write path this hangs off is unthrottled — the bash tool's
      // ctx.metadata fires per decoded stdout chunk — which measured 539-867 of
      // these UPDATEs per second, each running the correlated subquery below,
      // while the only consumers (deriveLiveness's 6m stall display and 10m
      // abandonment bound) cannot resolve anything finer than tens of seconds.
      // The staleness predicate is part of the WHERE rather than a process-local
      // cache so it stays correct across instances and restarts, and it also
      // makes the column monotonic: an out-of-order event carrying an older
      // `data.time` no longer drags it backwards. `IS NULL` is the first
      // disjunct because the column is nullable and a fresh row records NULL,
      // which must still take its first write (AGENTS.md, "Reading a nullable
      // column").
      db.update(ActorRegistryTable)
        .set({ last_activity_time: data.time })
        .where(
          and(
            eq(ActorRegistryTable.session_id, sessionID),
            eq(
              ActorRegistryTable.actor_id,
              sql`(SELECT ${MessageTable.agent_id} FROM ${MessageTable} WHERE ${MessageTable.id} = ${messageID})`,
            ),
            sql`(${ActorRegistryTable.last_activity_time} IS NULL OR ${ActorRegistryTable.last_activity_time} < ${data.time - ACTIVITY_COALESCE_MS})`,
          ),
        )
        .run()
    } catch (err) {
      if (!foreign(err)) throw err
      log.warn("ignored late part update", { partID: id, messageID, sessionID })
    }
  }),
]
