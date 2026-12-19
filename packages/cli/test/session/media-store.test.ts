import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { Database, eq } from "@/storage"
import { PartTable } from "@/session/session.sql"
import { MessageV2 } from "@/session/message-v2"
import { Session } from "@/session"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { ProviderID, ModelID } from "@/provider/schema"
import { SessionMedia } from "@/session/media-store"
import { Instance } from "@/project/instance"
import { Server } from "@/server/server"
import { SyncEvent } from "@/sync"
import { tmpdir } from "../fixture/fixture"
import type { Provider } from "@/provider"

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
)
const PNG_1X1_DATA_URL = `data:image/png;base64,${PNG_1X1.toString("base64")}`

function mockVisionModel(): Provider.Model {
  return {
    id: ModelID.make("test-vision"),
    providerID: ProviderID.make("anthropic"),
    api: { id: "claude-sonnet-4-5", url: "https://api.example.com", npm: "@ai-sdk/anthropic" },
    name: "Test Vision",
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: true },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 200000, output: 8192 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2026-01-01",
  }
}

describe("SessionMedia external store and bounded hydration", () => {
  test("storeMediaBytes deduplicates content-addressed files atomically without leaving temp files", async () => {
    await using tmp = await tmpdir()
    const prevDir = process.env["MIMOCODE_MEDIA_DIR"]
    const mediaDir = path.join(tmp.path, "media")
    process.env["MIMOCODE_MEDIA_DIR"] = mediaDir
    try {
      const first = SessionMedia.storeMediaBytes("image/png", PNG_1X1)
      const second = SessionMedia.storeMediaBytes("image/png", PNG_1X1)

      expect(first.url).toMatch(/^media:\/\/[a-f0-9]{64}\.png$/)
      expect(second).toEqual(first)
      expect(first.size).toBe(PNG_1X1.byteLength)
      expect(fs.readFileSync(first.path).equals(PNG_1X1)).toBe(true)

      const shardEntries = fs.readdirSync(path.dirname(first.path))
      expect(shardEntries).toEqual([path.basename(first.path)])
      expect(SessionMedia.resolveMediaFilePath(first.url)).toBe(first.path)
      expect(SessionMedia.resolveMediaFilePath("media://../etc/passwd.png")).toBeUndefined()
    } finally {
      if (prevDir === undefined) delete process.env["MIMOCODE_MEDIA_DIR"]
      else process.env["MIMOCODE_MEDIA_DIR"] = prevDir
    }
  })

  test("externalizePartMedia moves inline data URLs out of SQLite across FilePart, ToolPart, and oversized caps", async () => {
    await using tmp = await tmpdir()
    const prevDir = process.env["MIMOCODE_MEDIA_DIR"]
    const prevCap = process.env["MIMOCODE_MAX_ATTACHMENT_SIZE"]
    process.env["MIMOCODE_MEDIA_DIR"] = path.join(tmp.path, "media")
    try {
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          const session = await Effect.runPromise(
            Effect.gen(function* () {
              const svc = yield* Session.Service
              return yield* svc.create({ title: "externalize test" })
            }).pipe(Effect.provide(Session.defaultLayer)),
          )

          const userMsgID = MessageID.ascending()
          const asstMsgID = MessageID.ascending()
          const filePartID = PartID.ascending()
          const toolPartID = PartID.ascending()

          await Effect.runPromise(
            Effect.gen(function* () {
              const svc = yield* Session.Service
              yield* svc.updateMessage({
                id: userMsgID,
                sessionID: session.id,
                role: "user",
                time: { created: Date.now() },
                agent: "build",
                model: { providerID: ProviderID.make("anthropic"), modelID: ModelID.make("test-vision") },
              })
              yield* svc.updatePart({
                id: filePartID,
                sessionID: session.id,
                messageID: userMsgID,
                type: "file",
                mime: "image/png",
                filename: "shot.png",
                url: PNG_1X1_DATA_URL,
              })
              yield* svc.updateMessage({
                id: asstMsgID,
                sessionID: session.id,
                role: "assistant",
                parentID: userMsgID,
                time: { created: Date.now() },
                modelID: ModelID.make("test-vision"),
                providerID: ProviderID.make("anthropic"),
                mode: "build",
                agent: "build",
                path: { cwd: tmp.path, root: tmp.path },
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              })
              yield* svc.updatePart({
                id: toolPartID,
                sessionID: session.id,
                messageID: asstMsgID,
                type: "tool",
                callID: "call-1",
                tool: "read_image",
                state: {
                  status: "completed",
                  input: { file_path: "shot.png" },
                  output: "Image read successfully",
                  title: "shot.png",
                  metadata: {},
                  time: { start: 1, end: 2 },
                  attachments: [
                    {
                      id: PartID.ascending(),
                      sessionID: session.id,
                      messageID: asstMsgID,
                      type: "file",
                      mime: "image/png",
                      filename: "shot.png",
                      url: PNG_1X1_DATA_URL,
                    },
                  ],
                },
              })
            }).pipe(Effect.provide(Session.defaultLayer)),
          )

          // Raw SQLite rows contain lightweight media:// refs, never inline base64.
          const rawFile = Database.use((db) => db.select().from(PartTable).where(eq(PartTable.id, filePartID)).get())
          const rawTool = Database.use((db) => db.select().from(PartTable).where(eq(PartTable.id, toolPartID)).get())
          const rawFileData = rawFile?.data as MessageV2.FilePart | undefined
          expect(rawFileData?.type).toBe("file")
          expect(rawFileData?.url).toMatch(/^media:\/\/[a-f0-9]{64}\.png$/)
          expect(rawFileData?.size).toBe(PNG_1X1.byteLength)
          expect(JSON.stringify(rawFile?.data)).not.toContain("base64,")
          expect(JSON.stringify(rawTool?.data)).not.toContain("base64,")

          // Direct SyncEvent.run with oversized non-image attachment is dropped at the unified boundary.
          process.env["MIMOCODE_MAX_ATTACHMENT_SIZE"] = "16"
          const oversizedPdf = Buffer.alloc(64, 0x25).toString("base64")
          const oversizeToolID = PartID.ascending()
          SyncEvent.run(MessageV2.Event.PartUpdated, {
            sessionID: session.id,
            time: Date.now(),
            part: {
              id: oversizeToolID,
              sessionID: session.id,
              messageID: asstMsgID,
              type: "tool",
              callID: "call-oversize",
              tool: "mcp_custom",
              state: {
                status: "error",
                input: {},
                error: "Tool failed",
                time: { start: 1, end: 2 },
                attachments: [
                  {
                    id: PartID.ascending(),
                    sessionID: session.id,
                    messageID: asstMsgID,
                    type: "file",
                    mime: "application/pdf",
                    filename: "huge.pdf",
                    url: `data:application/pdf;base64,${oversizedPdf}`,
                  },
                ],
              },
            },
          })
          const rawOversize = Database.use((db) =>
            db.select().from(PartTable).where(eq(PartTable.id, oversizeToolID)).get(),
          )
          const rawOversizeData = rawOversize?.data as MessageV2.ToolPart | undefined
          expect(rawOversizeData?.type).toBe("tool")
          if (rawOversizeData?.type === "tool" && rawOversizeData.state.status === "error") {
            expect(rawOversizeData.state.attachments).toBeUndefined()
            expect(rawOversizeData.state.error).toContain("huge.pdf")
            expect(rawOversizeData.state.error).toContain("over the")
          }
        },
      })
    } finally {
      if (prevDir === undefined) delete process.env["MIMOCODE_MEDIA_DIR"]
      else process.env["MIMOCODE_MEDIA_DIR"] = prevDir
      if (prevCap === undefined) delete process.env["MIMOCODE_MAX_ATTACHMENT_SIZE"]
      else process.env["MIMOCODE_MAX_ATTACHMENT_SIZE"] = prevCap
    }
  })

  test("legacy inline base64 rows are stripped in SQLite under mediaMode=ref and served via HTTP with session scoping", async () => {
    await using tmp = await tmpdir()
    const prevDir = process.env["MIMOCODE_MEDIA_DIR"]
    process.env["MIMOCODE_MEDIA_DIR"] = path.join(tmp.path, "media")
    try {
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          const [sessionA, sessionB] = await Effect.runPromise(
            Effect.gen(function* () {
              const svc = yield* Session.Service
              return [yield* svc.create({ title: "legacy A" }), yield* svc.create({ title: "other B" })] as const
            }).pipe(Effect.provide(Session.defaultLayer)),
          )

          const msgA = MessageID.ascending()
          const legacyFilePartID = PartID.ascending()
          const legacyToolPartID = PartID.ascending()
          const extPartID = PartID.ascending()

          await Effect.runPromise(
            Effect.gen(function* () {
              const svc = yield* Session.Service
              yield* svc.updateMessage({
                id: msgA,
                sessionID: sessionA.id,
                role: "assistant",
                parentID: MessageID.ascending(),
                time: { created: Date.now() },
                modelID: ModelID.make("test-vision"),
                providerID: ProviderID.make("anthropic"),
                mode: "build",
                agent: "build",
                path: { cwd: tmp.path, root: tmp.path },
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              })
              yield* svc.updatePart({
                id: extPartID,
                sessionID: sessionA.id,
                messageID: msgA,
                type: "file",
                mime: "image/png",
                filename: "ext.png",
                url: PNG_1X1_DATA_URL,
              })
            }).pipe(Effect.provide(Session.defaultLayer)),
          )

          // Seed legacy SQLite rows directly (simulating a pre-upgrade DB).
          const legacyBytes = Buffer.from("legacy-png-payload-123456")
          const legacyDataUrl = `data:image/png;base64,${legacyBytes.toString("base64")}`
          Database.use((db) => {
            db.insert(PartTable)
              .values({
                id: legacyFilePartID,
                message_id: msgA,
                session_id: sessionA.id,
                time_created: Date.now(),
                data: {
                  type: "file",
                  mime: "image/png",
                  filename: "legacy.png",
                  url: legacyDataUrl,
                } as typeof PartTable.$inferInsert.data,
              })
              .run()
            db.insert(PartTable)
              .values({
                id: legacyToolPartID,
                message_id: msgA,
                session_id: sessionA.id,
                time_created: Date.now(),
                data: {
                  type: "tool",
                  callID: "call-legacy",
                  tool: "read_image",
                  state: {
                    status: "completed",
                    input: { file_path: "legacy.png" },
                    output: "ok",
                    title: "legacy.png",
                    metadata: {},
                    time: { start: 1, end: 2 },
                    attachments: [
                      {
                        id: PartID.ascending(),
                        sessionID: sessionA.id,
                        messageID: msgA,
                        type: "file",
                        mime: "image/png",
                        filename: "legacy-tool.png",
                        url: legacyDataUrl,
                      },
                    ],
                  },
                } as typeof PartTable.$inferInsert.data,
              })
              .run()
          })

          // `mediaMode: "ref"` returns lightweight part-media:// refs without mutating SQLite.
          const refPage = MessageV2.page({ sessionID: sessionA.id, limit: 10, mediaMode: "ref" })
          const parts = refPage.items[0]!.parts
          const fileRef = parts.find((p) => p.id === legacyFilePartID)
          const toolRef = parts.find((p) => p.id === legacyToolPartID)
          const extRef = parts.find((p) => p.id === extPartID)

          expect(fileRef?.type).toBe("file")
          if (fileRef?.type === "file") {
            expect(fileRef.url).toBe(`part-media://${legacyFilePartID}`)
            expect(fileRef.size).toBe(legacyBytes.byteLength)
          }
          expect(toolRef?.type).toBe("tool")
          if (toolRef?.type === "tool" && toolRef.state.status === "completed") {
            expect(toolRef.state.attachments?.[0]?.url).toBe(`part-media://${legacyToolPartID}/0`)
            expect(toolRef.state.attachments?.[0]?.size).toBe(legacyBytes.byteLength)
          }
          expect(extRef?.type).toBe("file")
          const extUrl = extRef?.type === "file" ? extRef.url : ""
          expect(extUrl).toMatch(/^media:\/\//)

          // Original legacy SQLite row remains untouched for downgrade compatibility.
          const untouched = Database.use((db) =>
            db.select().from(PartTable).where(eq(PartTable.id, legacyFilePartID)).get(),
          )
          const untouchedData = untouched?.data as MessageV2.FilePart | undefined
          expect(untouchedData?.type === "file" && untouchedData.url).toBe(legacyDataUrl)

          // HTTP route checks: ?media=ref + /media streaming + cross-session isolation.
          const { app } = Server.Default()
          const msgRes = await app.request(`/session/${sessionA.id}/message?limit=10&media=ref`)
          expect(msgRes.status).toBe(200)
          const msgBody = await msgRes.text()
          expect(msgBody).toContain(`part-media://${legacyFilePartID}`)
          expect(msgBody).toContain(`part-media://${legacyToolPartID}/0`)
          expect(msgBody).not.toContain(legacyBytes.toString("base64"))

          const legacyMediaRes = await app.request(
            `/session/${sessionA.id}/media?ref=${encodeURIComponent(`part-media://${legacyToolPartID}/0`)}`,
          )
          expect(legacyMediaRes.status).toBe(200)
          expect(legacyMediaRes.headers.get("content-type")).toBe("image/png")
          expect(Buffer.from(await legacyMediaRes.arrayBuffer()).equals(legacyBytes)).toBe(true)

          const extMediaRes = await app.request(`/session/${sessionA.id}/media?ref=${encodeURIComponent(extUrl)}`)
          expect(extMediaRes.status).toBe(200)
          expect(Buffer.from(await extMediaRes.arrayBuffer()).equals(PNG_1X1)).toBe(true)

          // Cross-session read must fail with 404, even if session B includes the ref URI inside a text part.
          const msgB = MessageID.ascending()
          await Effect.runPromise(
            Effect.gen(function* () {
              const svc = yield* Session.Service
              yield* svc.updateMessage({
                id: msgB,
                sessionID: sessionB.id,
                role: "user",
                time: { created: Date.now() },
                agent: "build",
                model: { providerID: ProviderID.make("anthropic"), modelID: ModelID.make("test-vision") },
              })
              yield* svc.updatePart({
                id: PartID.ascending(),
                sessionID: sessionB.id,
                messageID: msgB,
                type: "text",
                text: `Attempting spoofed reference: ${extUrl}`,
              })
            }).pipe(Effect.provide(Session.defaultLayer)),
          )
          const crossExtRes = await app.request(`/session/${sessionB.id}/media?ref=${encodeURIComponent(extUrl)}`)
          expect(crossExtRes.status).toBe(404)
          const crossLegacyRes = await app.request(
            `/session/${sessionB.id}/media?ref=${encodeURIComponent(`part-media://${legacyFilePartID}`)}`,
          )
          expect(crossLegacyRes.status).toBe(404)

          // Invalid / traversal ref returns 400.
          const badRes = await app.request(
            `/session/${sessionA.id}/media?ref=${encodeURIComponent("file:///etc/passwd")}`,
          )
          expect(badRes.status).toBe(400)
        },
      })
    } finally {
      if (prevDir === undefined) delete process.env["MIMOCODE_MEDIA_DIR"]
      else process.env["MIMOCODE_MEDIA_DIR"] = prevDir
    }
  })

  test("materializeMessagesMediaForModel enforces budget newest-first without reading omitted older files", async () => {
    await using tmp = await tmpdir()
    const prevDir = process.env["MIMOCODE_MEDIA_DIR"]
    process.env["MIMOCODE_MEDIA_DIR"] = path.join(tmp.path, "media")
    try {
      const oldImg = SessionMedia.storeMediaBytes("image/png", Buffer.alloc(600, 0x11))
      const newImg = SessionMedia.storeMediaBytes("image/png", Buffer.alloc(600, 0x22))
      const userImg = SessionMedia.storeMediaBytes("image/png", PNG_1X1)

      // Delete oldImg from disk: if budget gating skips it without reading, we get
      // MEDIA_BUDGET_OMITTED_NOTICE instead of unavailable notice.
      fs.rmSync(oldImg.path)

      const sid = SessionID.make("ses_budget_test")
      const u1 = MessageID.ascending()
      const a1 = MessageID.ascending()
      const u2 = MessageID.ascending()
      const messages: MessageV2.WithParts[] = [
        {
          info: {
            id: u1,
            sessionID: sid,
            role: "user",
            time: { created: 1 },
            agent: "build",
            model: { providerID: ProviderID.make("anthropic"), modelID: ModelID.make("test-vision") },
          },
          parts: [
            {
              id: PartID.ascending(),
              sessionID: sid,
              messageID: u1,
              type: "text",
              text: "old user",
            },
          ],
        },
        {
          info: {
            id: a1,
            sessionID: sid,
            role: "assistant",
            parentID: u1,
            time: { created: 2 },
            modelID: ModelID.make("test-vision"),
            providerID: ProviderID.make("anthropic"),
            mode: "build",
            agent: "build",
            path: { cwd: tmp.path, root: tmp.path },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          },
          parts: [
            {
              id: PartID.ascending(),
              sessionID: sid,
              messageID: a1,
              type: "tool",
              callID: "c-old",
              tool: "read_image",
              state: {
                status: "completed",
                input: { file_path: "old.png" },
                output: "old read",
                title: "old.png",
                metadata: {},
                time: { start: 1, end: 2 },
                attachments: [
                  {
                    id: PartID.ascending(),
                    sessionID: sid,
                    messageID: a1,
                    type: "file",
                    mime: "image/png",
                    url: oldImg.url,
                    size: oldImg.size,
                  },
                ],
              },
            },
            {
              id: PartID.ascending(),
              sessionID: sid,
              messageID: a1,
              type: "tool",
              callID: "c-new",
              tool: "read_image",
              state: {
                status: "completed",
                input: { file_path: "new.png" },
                output: "new read",
                title: "new.png",
                metadata: {},
                time: { start: 2, end: 3 },
                attachments: [
                  {
                    id: PartID.ascending(),
                    sessionID: sid,
                    messageID: a1,
                    type: "file",
                    mime: "image/png",
                    url: newImg.url,
                    size: newImg.size,
                  },
                ],
              },
            },
          ],
        },
        {
          info: {
            id: u2,
            sessionID: sid,
            role: "user",
            time: { created: 3 },
            agent: "build",
            model: { providerID: ProviderID.make("anthropic"), modelID: ModelID.make("test-vision") },
          },
          parts: [
            {
              id: PartID.ascending(),
              sessionID: sid,
              messageID: u2,
              type: "file",
              mime: "image/png",
              filename: "user.png",
              url: userImg.url,
              size: userImg.size,
            },
          ],
        },
      ]

      // Budget fits userImg (~114B) + newImg (~822B) = ~936B, but NOT oldImg (+822B).
      const materialized = SessionMedia.materializeMessagesMediaForModel(messages, { maxTotalBytes: 1200 })

      const oldTool = materialized[1]!.parts[0]!
      const newTool = materialized[1]!.parts[1]!
      const latestUserFile = materialized[2]!.parts[0]!

      expect(latestUserFile.type === "file" && latestUserFile.url).toBe(PNG_1X1_DATA_URL)
      expect(newTool.type === "tool" && newTool.state.status === "completed" && newTool.state.attachments?.[0]?.url).toMatch(
        /^data:image\/png;base64,/,
      )
      expect(oldTool.type).toBe("tool")
      if (oldTool.type === "tool" && oldTool.state.status === "completed") {
        expect(oldTool.state.attachments).toBeUndefined()
        expect(oldTool.state.output).toContain(SessionMedia.MEDIA_BUDGET_OMITTED_NOTICE)
      }

      // Converting to model messages succeeds cleanly and stripMedia skips disk I/O.
      const modelMsgs = await MessageV2.toModelMessages(materialized, mockVisionModel())
      expect(JSON.stringify(modelMsgs)).toContain(PNG_1X1.toString("base64"))

      fs.rmSync(userImg.path)
      const stripped = await MessageV2.toModelMessages(messages, mockVisionModel(), { stripMedia: true })
      expect(JSON.stringify(stripped)).toContain("[Attached image/png: user.png]")
    } finally {
      if (prevDir === undefined) delete process.env["MIMOCODE_MEDIA_DIR"]
      else process.env["MIMOCODE_MEDIA_DIR"] = prevDir
    }
  })
})
