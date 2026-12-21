import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Effect, Layer } from "effect"
import { Instance } from "../../src/project/instance"
import type { Provider } from "../../src/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Session as SessionNs } from "../../src/session"
import { MessageV2 } from "../../src/session/message-v2"
import { AttachmentBlob } from "../../src/session/attachment-blob"
import { migrateBatch } from "../../src/session/attachment-blob-migration"
import { PartTable } from "../../src/session/session.sql"
import { MessageID, PartID } from "../../src/session/schema"
import { Database, eq } from "../../src/storage"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Log } from "../../src/util"

void Log.init({ print: false })

afterEach(async () => {
  await Instance.disposeAll()
})

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
)
const PNG_URL = `data:image/png;base64,${PNG.toString("base64")}`

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "attachment-blob-"))
}

describe("AttachmentBlob store", () => {
  test("externalize writes the bytes once under their sha256 and hydrate restores the data URL", () => {
    const root = tmpRoot()
    const stored = AttachmentBlob.externalize({ mime: "image/png", url: PNG_URL, filename: "a.png" }, root)
    expect(stored.url.startsWith("file:")).toBe(true)
    expect(stored.url.endsWith(".png")).toBe(true)
    expect(stored.filename).toBe("a.png")
    expect(AttachmentBlob.isBlobUrl(stored.url, root)).toBe(true)

    const again = AttachmentBlob.externalize({ mime: "image/png", url: PNG_URL }, root)
    expect(again.url).toBe(stored.url)
    const files = fs.readdirSync(root, { recursive: true }).filter((name) => String(name).endsWith(".png"))
    expect(files).toHaveLength(1)

    expect(AttachmentBlob.hydrate(stored, root).url).toBe(PNG_URL)
  })

  test("leaves non-inline URLs and paths outside the store untouched", () => {
    const root = tmpRoot()
    const user = { mime: "image/png", url: pathToFileURL("/tmp/example/a.png").href }
    expect(AttachmentBlob.externalize(user, root)).toBe(user)
    expect(AttachmentBlob.hydrate(user, root)).toBe(user)
    expect(AttachmentBlob.isBlobUrl(pathToFileURL(path.join(root, "..", "escape.png")).href, root)).toBe(false)
    const remote = { mime: "image/png", url: "https://example.com/a.png" }
    expect(AttachmentBlob.externalize(remote, root)).toBe(remote)
  })

  test("a blob whose file is gone keeps its reference instead of throwing", () => {
    const root = tmpRoot()
    const stored = AttachmentBlob.externalize({ mime: "video/mp4", url: "data:video/mp4;base64,AAAA" }, root)
    fs.rmSync(root, { recursive: true, force: true })
    expect(AttachmentBlob.hydrate(stored, root)).toEqual(stored)
  })

  test("mapFiles covers file parts and finished tool attachments only", () => {
    const fn = <F extends { mime: string; url: string }>(file: F): F => ({ ...file, url: "mapped" })
    expect(AttachmentBlob.mapFiles({ type: "file", mime: "image/png", url: PNG_URL }, fn).url).toBe("mapped")
    const tool = {
      type: "tool",
      state: { status: "completed", attachments: [{ mime: "image/png", url: PNG_URL }] },
    }
    expect(AttachmentBlob.mapFiles(tool, fn).state.attachments[0].url).toBe("mapped")
    const running = { type: "tool", state: { status: "running" } }
    expect(AttachmentBlob.mapFiles(running, fn)).toBe(running)
    const text = { type: "text", text: PNG_URL }
    expect(AttachmentBlob.mapFiles(text, fn)).toBe(text)
  })
})

const it = testEffect(Layer.mergeAll(SessionNs.defaultLayer, CrossSpawnSpawner.defaultLayer))

const ref = { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model") }

const model = {
  id: "test-model",
  providerID: "test",
  name: "Test",
  limit: { context: 100_000, output: 10_000 },
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  capabilities: {
    toolcall: true,
    attachment: true,
    reasoning: false,
    temperature: true,
    input: { text: true, image: true, audio: false, video: false },
    output: { text: true, image: false, audio: false, video: false },
  },
  api: { id: "test-model", npm: "@ai-sdk/anthropic" },
  options: {},
} as Provider.Model

const seed = Effect.gen(function* () {
  const sessions = yield* SessionNs.Service
  const info = yield* sessions.create({})
  const user = yield* sessions.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID: info.id,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* sessions.updatePart({
    id: PartID.ascending(),
    messageID: user.id,
    sessionID: info.id,
    type: "text",
    text: "look at these",
  })
  const userFile = yield* sessions.updatePart({
    id: PartID.ascending(),
    messageID: user.id,
    sessionID: info.id,
    type: "file",
    mime: "image/png",
    filename: "pasted.png",
    url: PNG_URL,
  })
  const assistant = yield* sessions.updateMessage({
    id: MessageID.ascending(),
    role: "assistant",
    sessionID: info.id,
    agent: "build",
    parentID: user.id,
    providerID: ref.providerID,
    modelID: ref.modelID,
    mode: "build",
    path: { cwd: "/tmp/example", root: "/tmp/example" },
    cost: 0,
    finish: "tool-calls",
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: Date.now(), completed: Date.now() },
  })
  const tool = yield* sessions.updatePart({
    id: PartID.ascending(),
    messageID: assistant.id,
    sessionID: info.id,
    type: "tool",
    callID: "call-image",
    tool: "read_image",
    state: {
      status: "completed",
      input: { file_path: "/tmp/example/a.png" },
      output: "Image read",
      title: "a.png",
      metadata: {},
      attachments: [
        {
          id: PartID.ascending(),
          sessionID: info.id,
          messageID: assistant.id,
          type: "file",
          mime: "image/png",
          url: PNG_URL,
        },
      ],
      time: { start: 1, end: 2 },
    },
  })
  return { info, userFile, tool }
})

function storedData(id: string) {
  return Database.use((db) => db.select({ data: PartTable.data }).from(PartTable).where(eq(PartTable.id, id as PartID)).get())
    ?.data
}

describe("inline media leaves part rows", () => {
  it.live(
    "parts are stored as blob references and rebuilt into base64 only for the model request",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* SessionNs.Service
        const { info, userFile, tool } = yield* seed

        const fileRow = JSON.stringify(storedData(userFile.id))
        const toolRow = JSON.stringify(storedData(tool.id))
        expect(fileRow).not.toContain(";base64,")
        expect(toolRow).not.toContain(";base64,")
        expect(fileRow).toContain("file://")

        const stored = yield* sessions.messages({ sessionID: info.id })
        const rendered = yield* Effect.promise(() => MessageV2.toModelMessages(stored, model))
        const body = JSON.stringify(rendered)
        const encoded = PNG.toString("base64")
        expect(body.split(encoded).length - 1).toBe(2)
      }),
    ),
  )

  it.live(
    "stripMedia never reads stored media back",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* SessionNs.Service
        const { info } = yield* seed
        const stored = yield* sessions.messages({ sessionID: info.id })
        const rendered = yield* Effect.promise(() => MessageV2.toModelMessages(stored, model, { stripMedia: true }))
        expect(JSON.stringify(rendered)).not.toContain(PNG.toString("base64"))
      }),
    ),
  )

  it.live(
    "the background migration moves rows written before the store existed",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const { userFile, tool } = yield* seed
        // Re-create the legacy shape: inline base64 written straight into the rows.
        const legacy = (id: string) => {
          const data = storedData(id)
          if (!data) throw new Error("row missing")
          const inline = AttachmentBlob.mapFiles(data, (file) => AttachmentBlob.hydrate(file))
          Database.use((db) => db.update(PartTable).set({ data: inline }).where(eq(PartTable.id, id as PartID)).run())
        }
        legacy(userFile.id)
        legacy(tool.id)
        expect(JSON.stringify(storedData(tool.id))).toContain(";base64,")

        const state = { cursor: 0, moved: 0 }
        while (migrateBatch(Database.Client(), state, { budgetMs: 1000 })) {}
        expect(state.moved).toBe(2)
        expect(JSON.stringify(storedData(userFile.id))).not.toContain(";base64,")
        expect(JSON.stringify(storedData(tool.id))).not.toContain(";base64,")

        const again = { cursor: 0, moved: 0 }
        while (migrateBatch(Database.Client(), again, { budgetMs: 1000 })) {}
        expect(again.moved).toBe(0)
      }),
    ),
  )
})
