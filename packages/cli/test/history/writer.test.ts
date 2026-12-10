import { afterEach, describe, expect } from "bun:test"
import { Effect, Layer, Schedule } from "effect"
import { AppRuntime } from "../../src/effect/app-runtime"
import { Database, eq } from "../../src/storage"
import { SyncEvent } from "../../src/sync"
import { HistoryFtsTable } from "../../src/history/fts.sql"
import { MessageTable, PartTable, SessionTable } from "../../src/session/session.sql"
import { ProjectTable } from "../../src/project/project.sql"
import { Bus } from "../../src/bus"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { History } from "../../src/history"
import * as Writer from "../../src/history/writer"
import { Instance } from "../../src/project/instance"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"

afterEach(async () => {
  Database.use((db) => {
    db.delete(HistoryFtsTable).run()
    db.delete(PartTable).run()
    db.delete(MessageTable).run()
    db.delete(SessionTable).run()
    db.delete(ProjectTable).run()
  })
  await Instance.disposeAll()
})

const it = testEffect(Layer.mergeAll(History.defaultLayer, Bus.defaultLayer, CrossSpawnSpawner.defaultLayer))

function seedSession() {
  const sessionID = SessionID.descending()
  const now = Date.now()
  Database.use((db) => {
    db.insert(ProjectTable)
      .values({
        id: "proj_t" as any,
        worktree: "/tmp",
        sandboxes: [] as any,
        time_created: now,
        time_updated: now,
      } as any)
      .run()
    db.insert(SessionTable)
      .values({
        id: sessionID as any,
        project_id: "proj_t" as any,
        slug: "x",
        directory: "/tmp",
        title: "t",
        version: "1",
        time_created: now,
        time_updated: now,
      })
      .run()
    db.insert(MessageTable)
      .values({
        id: "msg_t" as any,
        session_id: sessionID as any,
        agent_id: "main",
        data: { role: "user" } as any,
        time_created: now,
        time_updated: now,
      })
      .run()
  })
  return sessionID
}

describe("History.Writer", () => {
  it.live("PartUpdated for text part → writes one history_fts row", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessionID = seedSession()
        const writer = yield* Writer.Service
        yield* writer.init()
        const bus = yield* Bus.Service
        yield* bus.publish(SyncEvent.unsafeAsBusEvent(MessageV2.Event.PartUpdated), {
          sessionID: sessionID as any,
          part: {
            id: "prt_w1",
            sessionID: sessionID,
            messageID: "msg_t",
            type: "text",
            text: "hello data:image/png;base64,YWJj world",
          } as any,
          time: Date.now(),
        })

        yield* Effect.sleep("200 millis")

        const row = Database.use((db) =>
          db.select().from(HistoryFtsTable).where(eq(HistoryFtsTable.part_id, "prt_w1")).get(),
        )
        expect(row).toBeTruthy()
        expect(row?.body).toBe("hello [media image/png] world")
        expect(row?.body).not.toContain("YWJj")
        expect(row?.session_id).toBe(sessionID)
        expect(row?.project_id).toBe("proj_t")
      }),
    ),
  )

  it.live("syncing a part writes its history row and syncing removal deletes it", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessionID = seedSession()
        const messageID = MessageID.make("msg_t")
        const partID = PartID.ascending()
        yield* Effect.promise(() => AppRuntime.runPromise(Writer.Service.use((writer) => writer.init())))
        const historyRow = Effect.sync(() =>
          Database.use((db) => db.select().from(HistoryFtsTable).where(eq(HistoryFtsTable.part_id, partID)).get()),
        )
        SyncEvent.run(MessageV2.Event.PartUpdated, {
          sessionID,
          part: { id: partID, sessionID, messageID, type: "text", text: "will be removed" },
          time: Date.now(),
        })
        const written = yield* historyRow.pipe(
          Effect.repeat({ schedule: Schedule.spaced("10 millis"), until: (row) => row !== undefined }),
          Effect.timeout("3 seconds"),
        )
        expect(written?.body).toBe("will be removed")
        SyncEvent.run(MessageV2.Event.PartRemoved, { sessionID, messageID, partID })
        const removed = yield* historyRow.pipe(
          Effect.repeat({ schedule: Schedule.spaced("10 millis"), until: (row) => row === undefined }),
          Effect.timeout("3 seconds"),
        )
        expect(removed).toBeUndefined()
      }),
    ),
  )

  it.live("tool pending/running parts are NOT written", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessionID = seedSession()
        const writer = yield* Writer.Service
        yield* writer.init()
        const bus = yield* Bus.Service
        yield* bus.publish(SyncEvent.unsafeAsBusEvent(MessageV2.Event.PartUpdated), {
          sessionID: sessionID as any,
          part: {
            id: "prt_w3",
            sessionID: sessionID,
            messageID: "msg_t",
            type: "tool",
            tool: "Bash",
            state: { status: "running", input: { command: "ls" } },
          } as any,
          time: Date.now(),
        })
        yield* Effect.sleep("200 millis")

        const row = Database.use((db) =>
          db.select().from(HistoryFtsTable).where(eq(HistoryFtsTable.part_id, "prt_w3")).get(),
        )
        expect(row).toBeUndefined()
      }),
    ),
  )
})
