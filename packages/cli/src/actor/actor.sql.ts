import { sqliteTable, text, integer, index, primaryKey } from "drizzle-orm/sqlite-core"
import { SessionTable } from "../session/session.sql"
import type { SessionID, MessageID } from "../session/schema"
import { Timestamps } from "../storage/schema.sql"

export const ActorRegistryTable = sqliteTable(
  "actor_registry",
  {
    session_id: text()
      .$type<SessionID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    actor_id: text().notNull(),
    mode: text().$type<"peer" | "subagent" | "main">().notNull(),
    parent_actor_id: text(),
    status: text().$type<"pending" | "running" | "idle">().notNull(),
    last_outcome: text().$type<"success" | "failure" | "cancelled">(),
    result_message_id: text().$type<MessageID>(),
    lifecycle: text().$type<"ephemeral" | "persistent">().notNull(),
    agent: text().notNull(),
    description: text().notNull(),
    context_mode: text().$type<"none" | "state" | "full">().notNull(),
    context_watermark: text().$type<MessageID>(),
    background: integer({ mode: "boolean" }).notNull(),
    // Legacy column. Existing rows may contain a tool list, which actors ignore.
    tools: text({ mode: "json" }),
    last_turn_time: integer().notNull(),
    turn_count: integer().notNull().default(0),
    // Last time ANY part write landed for this actor's (session_id, agent_id)
    // slice — the last moment something actually succeeded, at per-API-call
    // granularity instead of per-completed-step. Nullable on purpose: rows that
    // predate this column, and a row read in the instant between register() and
    // its first part write, have genuinely recorded no activity, and NULL states
    // that rather than inventing a timestamp. Written by the PartUpdated
    // projector (session/projectors.ts), the single writer of `part` rows.
    last_activity_time: integer(),
    last_error: text(),
    instance_id: text().notNull(),
    time_completed: integer(),
    ...Timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.session_id, table.actor_id] }),
    index("actor_registry_session_agent_idx").on(table.session_id, table.agent),
    index("actor_registry_session_parent_idx").on(table.session_id, table.parent_actor_id),
    index("actor_registry_status_idx").on(table.status),
    index("actor_registry_status_last_turn_idx").on(table.status, table.last_turn_time),
  ],
)
