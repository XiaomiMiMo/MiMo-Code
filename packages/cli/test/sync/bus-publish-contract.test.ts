import { describe, expect, test } from "bun:test"
import { Bus } from "../../src/bus"
import { BusEvent } from "../../src/bus/bus-event"
import { AppRuntime } from "../../src/effect/app-runtime"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { SessionID } from "../../src/session/schema"
import { SyncEvent } from "../../src/sync"
import { tmpdir } from "../fixture/fixture"
import z from "zod"

describe("SyncEvent / Bus type & busSchema contracts", () => {
  test("rejects direct Bus.publish of SyncEvent definitions at compile time while permitting Bus.subscribe", () => {
    const checkCompile = () => {
      const Plain = BusEvent.define("test.plain", z.object({ ok: z.boolean() }))
      void Bus.publish(Plain, { ok: true })
      // @ts-expect-error SyncEvent definitions must flow through SyncEvent.run, never Bus.publish directly
      void Bus.publish(Session.Event.Created, {} as z.infer<typeof Session.Event.Created.properties>)
      // @ts-expect-error Partial-update SyncEvent definitions must not be passed directly to Bus.publish
      void Bus.publish(Session.Event.Updated, {} as z.infer<typeof Session.Event.Updated.properties>)
      const unsub = Bus.subscribe(Session.Event.Updated, (evt) => evt.properties.info.title)
      unsub()
    }
    expect(typeof checkCompile).toBe("function")
  })

  test("reshapes session.updated through convertEvent to satisfy busSchema (Session.Event.Updated.properties)", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const created = await AppRuntime.runPromise(Session.Service.use((s) => s.create({})))
        const observed = Promise.withResolvers<unknown>()
        const unsub = Bus.subscribe(Session.Event.Updated, (evt) => {
          if (evt.properties.sessionID === created.id) observed.resolve(evt.properties)
        })
        try {
          SyncEvent.run(Session.Event.Updated, {
            sessionID: SessionID.make(created.id),
            previousRevision: created.titleRevision,
            info: { title: "renamed-via-sync", titleSource: "user", titleRevision: created.titleRevision + 1 },
          })
          const data = Session.Event.Updated.properties.parse(await observed.promise)
          expect(data.info.title).toBe("renamed-via-sync")
          expect(data.info.id).toBe(created.id)
        } finally {
          unsub()
        }
      },
    })
  })
})
