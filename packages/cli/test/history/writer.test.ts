// [TP-SE-R5-04] History.Writer batching, debounce coalescing, resume flush, and FTS5 auto-heal.
import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Database, eq } from "../../src/storage"
import { HistoryFtsTable } from "../../src/history/fts.sql"
import { MessageTable, PartTable, SessionTable } from "../../src/session/session.sql"
import { ProjectTable } from "../../src/project/project.sql"
import { Bus } from "../../src/bus"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionID } from "../../src/session/schema"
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
        yield* bus.publish(MessageV2.Event.PartUpdated, {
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

  it.live("PartRemoved deletes the row", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessionID = seedSession()
        const writer = yield* Writer.Service
        yield* writer.init()
        const bus = yield* Bus.Service
        yield* bus.publish(MessageV2.Event.PartUpdated, {
          sessionID: sessionID as any,
          part: {
            id: "prt_w2",
            sessionID: sessionID,
            messageID: "msg_t",
            type: "text",
            text: "will be removed",
          } as any,
          time: Date.now(),
        })
        yield* Effect.sleep("200 millis")

        yield* bus.publish(MessageV2.Event.PartRemoved, {
          sessionID: sessionID as any,
          messageID: "msg_t" as any,
          partID: "prt_w2" as any,
        })
        yield* Effect.sleep("200 millis")

        const row = Database.use((db) =>
          db.select().from(HistoryFtsTable).where(eq(HistoryFtsTable.part_id, "prt_w2")).get(),
        )
        expect(row).toBeUndefined()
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
        yield* bus.publish(MessageV2.Event.PartUpdated, {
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

  it.live("coalesces streaming PartUpdated bursts for the same part into minimal writes and preserves final text", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessionID = seedSession()
        const writer = yield* Writer.Service
        yield* writer.init()
        const bus = yield* Bus.Service
        const db = Database.Client()
        db.$client.exec("CREATE TEMP TABLE IF NOT EXISTS _writer_audit (n INTEGER)")
        db.$client.exec("DELETE FROM _writer_audit")
        db.$client.exec("CREATE TEMP TRIGGER _writer_count AFTER INSERT ON history_fts BEGIN INSERT INTO _writer_audit VALUES (1); END")
        try {
          for (let i = 1; i <= 25; i++) {
            yield* bus.publish(MessageV2.Event.PartUpdated, {
              sessionID: sessionID as any,
              part: {
                id: "prt_stream",
                sessionID,
                messageID: "msg_t",
                type: "text",
                text: `streaming chunk final_${i}`,
              } as any,
              time: i,
            })
          }
          yield* Effect.sleep("150 millis")
          const row = db.select().from(HistoryFtsTable).where(eq(HistoryFtsTable.part_id, "prt_stream")).get()
          expect(row?.body).toBe("streaming chunk final_25")
          const count = (db.$client.prepare("SELECT count(*) AS c FROM _writer_audit").get() as { c: number }).c
          expect(count).toBeLessThanOrEqual(2)
        } finally {
          db.$client.exec("DROP TRIGGER IF EXISTS _writer_count")
        }
      }),
    ),
  )

  it.live("PartRemoved after buffered PartUpdated deletes cleanly without resurrecting the row", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessionID = seedSession()
        const writer = yield* Writer.Service
        yield* writer.init()
        const bus = yield* Bus.Service
        yield* bus.publish(MessageV2.Event.PartUpdated, {
          sessionID: sessionID as any,
          part: {
            id: "prt_race_del",
            sessionID,
            messageID: "msg_t",
            type: "text",
            text: "ephemeral text",
          } as any,
          time: Date.now(),
        })
        yield* bus.publish(MessageV2.Event.PartRemoved, {
          sessionID: sessionID as any,
          messageID: "msg_t" as any,
          partID: "prt_race_del" as any,
        })
        yield* Effect.sleep("150 millis")
        const row = Database.use((db) =>
          db.select().from(HistoryFtsTable).where(eq(HistoryFtsTable.part_id, "prt_race_del")).get(),
        )
        expect(row).toBeUndefined()
      }),
    ),
  )

  it.live("auto-heals corrupted history_fts_idx on write and persists the triggering part", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessionID = seedSession()
        const writer = yield* Writer.Service
        yield* writer.init()
        const bus = yield* Bus.Service
        const db = Database.Client()
        // Seed an existing row, then wipe FTS5 shadow index via delete-all so updating that row
        // triggers external-content SQLITE_CORRUPT_VTAB until writer self-heals via rebuild.
        yield* bus.publish(MessageV2.Event.PartUpdated, {
          sessionID: sessionID as any,
          part: {
            id: "prt_heal",
            sessionID,
            messageID: "msg_t",
            type: "text",
            text: "initial_before_corrupt",
          } as any,
          time: 1,
        })
        yield* Effect.sleep("150 millis")
        db.$client.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('delete-all')")

        yield* bus.publish(MessageV2.Event.PartUpdated, {
          sessionID: sessionID as any,
          part: {
            id: "prt_heal",
            sessionID,
            messageID: "msg_t",
            type: "text",
            text: "healed_unique_needle_ok",
          } as any,
          time: 2,
        })
        yield* Effect.sleep("150 millis")

        const row = db.select().from(HistoryFtsTable).where(eq(HistoryFtsTable.part_id, "prt_heal")).get()
        expect(row?.body).toBe("healed_unique_needle_ok")
        expect(() => db.$client.exec("INSERT INTO history_fts_idx(history_fts_idx) VALUES('integrity-check')")).not.toThrow()
        expect(
          db.$client.prepare("SELECT count(*) AS n FROM history_fts_idx WHERE history_fts_idx MATCH 'healed_unique_needle_ok'").get(),
        ).toEqual({ n: 1 })
      }),
    ),
  )

  it.live("caps each batch to MAX_BATCH and drains >32 distinct parts cleanly across ticks", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const writer = yield* Writer.Service
        const bus = yield* Bus.Service
        yield* writer.init()

        const sessionID = seedSession()
        for (let i = 0; i < 40; i++) {
          yield* bus.publish(MessageV2.Event.PartUpdated, {
            sessionID: sessionID as any,
            part: {
              id: `prt_batch_${i}`,
              sessionID,
              messageID: "msg_t",
              type: "text",
              text: `batch_item_token_${i}`,
            } as any,
            time: 100 + i,
          })
        }
        yield* Effect.sleep("200 millis")
        const count = Database.Client()
          .$client.prepare("SELECT count(*) AS n FROM history_fts WHERE session_id = ?")
          .get(sessionID)
        expect(count).toEqual({ n: 40 })
      }),
    ),
  )

  test("scheduler preserves active busy-backoff timer across bursts/deletes, drains on resume, and never reschedules onBeforeClose", async () => {
    let busyMode = true
    let canFlush = true
    const commits: Array<readonly string[]> = []
    let dropped = 0
    const scheduler = Writer.createWriterScheduler<string>({
      commit: (jobs) => {
        commits.push(jobs)
        return busyMode ? "busy" : "ok"
      },
      canFlush: () => canFlush,
      debounceMs: 10,
      maxBatch: 2,
      maxBusyRetries: 3,
      busyBackoffMs: 120,
      onDropBusy: (count) => {
        dropped += count
      },
    })
    try {
      // Fill a full batch and trigger immediate flush -> hits busy -> arms 120ms backoff timer
      scheduler.enqueue("p1", "v1", false)
      scheduler.enqueue("p2", "v2", false)
      await Bun.sleep(25)
      expect(commits).toHaveLength(1)
      expect(scheduler.activeTimerKind()).toBe("backoff")

      // Incoming burst and immediate PartRemoved while backed off MUST NOT preempt backoff timer
      scheduler.enqueue("p3", "v3", false)
      scheduler.enqueue("p4", "v4", true)
      await Bun.sleep(30)
      expect(commits).toHaveLength(1)
      expect(scheduler.activeTimerKind()).toBe("backoff")
      expect(dropped).toBe(0)

      // Release busy lock; backoff timer fires and drains all buffered items
      busyMode = false
      await Bun.sleep(160)
      expect(scheduler.pendingSize()).toBe(0)
      expect(commits.flat().sort()).toEqual(["v1", "v1", "v2", "v2", "v3", "v4"].sort())

      // Suspend retains buffered writes and onResume flushes them
      canFlush = false
      scheduler.enqueue("p5", "v5", true)
      await Bun.sleep(25)
      expect(scheduler.pendingSize()).toBe(1)
      canFlush = true
      scheduler.onResume()
      await Bun.sleep(25)
      expect(scheduler.pendingSize()).toBe(0)

      // onBeforeClose hitting busy must NOT schedule a retry timer after close
      busyMode = true
      scheduler.enqueue("p6", "v6", false)
      scheduler.onBeforeClose()
      expect(scheduler.activeTimerKind()).toBe("none")
    } finally {
      scheduler.dispose()
    }
  })

  test("commitBatch returns 'busy' when prepareJob resolver throws SQLITE_BUSY instead of dropping", () => {
    const busyResolver = {
      role: () => Effect.die(Object.assign(new Error("SQLITE_BUSY: database is locked"), { code: "SQLITE_BUSY" })),
      summary: () => Effect.succeed(false),
      projectID: () => Effect.succeed("proj_1"),
    } as never
    const outcome = Writer.commitBatch(
      [
        {
          type: "upsert",
          part: { id: "prt_busy", sessionID: "ses_1", messageID: "msg_1", type: "text", text: "hi" } as never,
          time: 1,
        },
      ],
      busyResolver,
    )
    expect(outcome).toBe("busy")
  })

  it.live("flushes writes buffered during real Database.suspend() upon Database.resume() even while Client.isLoaded() is false", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const writer = yield* Writer.Service
        const bus = yield* Bus.Service
        yield* writer.init()

        // Ensure DB is initialized, then suspend (resets Database.Client so isLoaded() === false).
        Database.Client()
        Database.suspend()
        try {
          expect(Database.isSuspended()).toBe(true)
          expect(Database.Client.isLoaded()).toBe(false)

          const sessionID = SessionID.descending()
          yield* bus.publish(MessageV2.Event.PartUpdated, {
            sessionID: sessionID as any,
            part: {
              id: "prt_after_resume",
              sessionID,
              messageID: "msg_after_resume",
              type: "text",
              text: "flushed_after_real_resume_needle",
            } as any,
            time: 777,
          })
          // Wait past debounce window while suspended: DB must remain closed and unloaded.
          yield* Effect.sleep("120 millis")
          expect(Database.Client.isLoaded()).toBe(false)

          // Resume clears suspended without eagerly opening Database.Client();
          // onResume must lazily open the DB and flush the buffered part into history_fts.
          Database.resume()
          expect(Database.Client.isLoaded()).toBe(false)
          yield* Effect.sleep("120 millis")

          expect(Database.Client.isLoaded()).toBe(true)
          const row = Database.use((db) =>
            db.select().from(HistoryFtsTable).where(eq(HistoryFtsTable.part_id, "prt_after_resume")).get(),
          )
          expect(row?.body).toBe("flushed_after_real_resume_needle")
        } finally {
          if (Database.isSuspended()) Database.resume()
        }
      }),
    ),
  )
})
