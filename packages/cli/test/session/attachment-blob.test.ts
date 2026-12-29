import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { Effect, Layer } from "effect"
import { GlobalBus, type GlobalEvent } from "../../src/bus/global"
import { Flag } from "../../src/flag/flag"
import z from "zod"
import { Instance } from "../../src/project/instance"
import type { Provider } from "../../src/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Session as SessionNs } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { MessageV2 } from "../../src/session/message-v2"
import { AttachmentBlob } from "../../src/session/attachment-blob"
import { migrateBatch, SCAN_WINDOW, VERSION as BLOB_MIGRATION_VERSION } from "../../src/session/attachment-blob-migration"
import { buildFileManifest } from "../../src/session/compaction"
import { serializePart } from "../../src/session/trajectory"
import { AttachmentBlobMigrationTable, PartTable } from "../../src/session/session.sql"
import { MessageID, PartID } from "../../src/session/schema"
import { Database, eq } from "../../src/storage"
import { captureExportData } from "../../src/cli/cmd/export"
import { storeImportedSession } from "../../src/cli/cmd/import"
import { formatTranscript } from "../../src/cli/cmd/tui/util/transcript"
import { projection } from "../../src/history/projection"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { clearTestTable } from "../fixture/db"
import { testEffect } from "../lib/effect"
import { Log } from "../../src/util"

void Log.init({ print: false })

const roots: string[] = []

afterEach(async () => {
  await Instance.disposeAll()
  for (const root of roots.splice(0)) removeTree(root)
})

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
)
const PNG_URL = `data:image/png;base64,${PNG.toString("base64")}`

/** Blobs are read-only; Windows refuses to delete them until they are writable again. */
function removeTree(root: string) {
  if (!fs.existsSync(root)) return
  for (const name of fs.readdirSync(root, { recursive: true })) fs.chmodSync(path.join(root, String(name)), 0o755)
  fs.rmSync(root, { recursive: true, force: true })
}

function tmpRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "attachment-blob-"))
  roots.push(root)
  return root
}

describe("AttachmentBlob store", () => {
  test("externalize stores the bytes once by content and hydrate restores the exact data URL", async () => {
    const root = tmpRoot()
    const stored = AttachmentBlob.externalize({ mime: "image/png", url: PNG_URL, filename: "a.png" }, root)
    const sha = createHash("sha256").update(PNG).digest("hex")
    expect(stored.url).toBe(`mimo-blob://${sha}`)
    expect(stored.filename).toBe("a.png")
    expect(AttachmentBlob.isBlobUrl(stored.url)).toBe(true)

    // Same bytes under another media type share the one stored file.
    const again = AttachmentBlob.externalize({ mime: "application/octet-stream", url: `data:application/octet-stream;base64,${PNG.toString("base64")}` }, root)
    expect(again.url).toBe(stored.url)
    const file = AttachmentBlob.blobPath(sha, root)
    expect(fs.readdirSync(path.dirname(file))).toEqual([sha])
    expect(fs.statSync(file).mode & 0o222).toBe(0)
    expect(fs.existsSync(path.join(root, ".metadata_never_index"))).toBe(true)

    expect(AttachmentBlob.hydrate(stored, root).url).toBe(PNG_URL)
    expect((await AttachmentBlob.hydrateAsync(stored, root)).url).toBe(PNG_URL)
  })

  test("references resolve against the current root, so a moved data directory keeps working", () => {
    const root = tmpRoot()
    const stored = AttachmentBlob.externalize({ mime: "image/png", url: PNG_URL }, root)
    const moved = tmpRoot()
    fs.cpSync(root, moved, { recursive: true })
    removeTree(root)
    expect(AttachmentBlob.hydrate(stored, moved).url).toBe(PNG_URL)
  })

  test("equal-length corruption is detected and replaced on the next write", () => {
    const root = tmpRoot()
    const stored = AttachmentBlob.externalize({ mime: "image/png", url: PNG_URL }, root)
    const file = AttachmentBlob.blobPath(AttachmentBlob.referenceOf(stored.url)!, root)
    fs.chmodSync(file, 0o644)
    fs.writeFileSync(file, Buffer.alloc(PNG.byteLength, 7))
    expect(AttachmentBlob.hydrate(stored, root)).toEqual(stored)
    AttachmentBlob.put(PNG, root)
    expect(AttachmentBlob.hydrate(stored, root).url).toBe(PNG_URL)
  })

  test("portable events carry stored media and externalized tool output inline", () => {
    const stored = AttachmentBlob.externalize({ mime: "image/png", url: PNG_URL })
    const event = { sessionID: "ses_example", part: { type: "file", mime: "image/png", url: stored.url } }
    expect(AttachmentBlob.portableEvent(event).part.url).toBe(PNG_URL)

    const largeOutput = "line-content\n".repeat(3500)
    const toolPart = AttachmentBlob.externalizePart({
      type: "tool",
      state: { status: "completed", output: largeOutput, metadata: { output: largeOutput } },
    })
    expect(AttachmentBlob.isBlobUrl(toolPart.state.output)).toBe(true)
    const portableTool = AttachmentBlob.portableEvent({ sessionID: "ses_example", part: toolPart })
    expect(portableTool.part.state.output).toBe(largeOutput)

    const other = { sessionID: "ses_example", info: { id: "msg_example" } }
    expect(AttachmentBlob.portableEvent(other)).toBe(other)
  })

  test("externalizePart externalizes user files and large completed tool outputs with bounded previews", () => {
    const root = tmpRoot()
    const userFile = { type: "file", mime: "image/png", url: PNG_URL, filename: "clip.png" }
    const movedFile = AttachmentBlob.externalizePart(userFile, root)
    expect(AttachmentBlob.isBlobUrl(movedFile.url)).toBe(true)
    expect(AttachmentBlob.externalizePart(movedFile, root)).toBe(movedFile)

    const smallTool = { type: "tool", state: { status: "completed", output: "small output", metadata: {} } }
    expect(AttachmentBlob.externalizePart(smallTool, root)).toBe(smallTool)

    const largeOutput = "A".repeat(AttachmentBlob.TOOL_OUTPUT_EXTERNALIZE_BYTES + 1234)
    const largeTool = {
      type: "tool",
      state: {
        status: "completed",
        output: largeOutput,
        metadata: { exit: 0, output: largeOutput },
      },
    }
    const movedTool = AttachmentBlob.externalizePart(largeTool, root)
    expect(AttachmentBlob.isBlobUrl(movedTool.state.output)).toBe(true)
    expect(AttachmentBlob.isBlobUrl(movedTool.state.metadata.output)).toBe(true)
    expect(movedTool.state.metadata.output).toBe(movedTool.state.output)
    expect((movedTool.state.metadata as Record<string, unknown>).outputPreview).toBe(
      largeOutput.slice(0, AttachmentBlob.TOOL_OUTPUT_PREVIEW_CHARS),
    )
    expect((movedTool.state.metadata as Record<string, unknown>).outputPreview).toHaveLength(
      AttachmentBlob.TOOL_OUTPUT_PREVIEW_CHARS,
    )
    // Idempotent on already externalized tool output.
    expect(AttachmentBlob.externalizePart(movedTool, root)).toBe(movedTool)
    // Strictly round-trip symmetric with hydratePart (isDeepStrictEqual).
    expect(isDeepStrictEqual(AttachmentBlob.hydratePart(movedTool, root), largeTool)).toBe(true)

    // Distinct 20 KiB metadata.output + 40 KiB state.output round-trip losslessly.
    const distinctMetaOutput = "M".repeat(20 * 1024)
    const distinctTool = {
      type: "tool",
      state: {
        status: "completed",
        output: largeOutput,
        metadata: { exit: 0, output: distinctMetaOutput },
      },
    }
    const movedDistinct = AttachmentBlob.externalizePart(distinctTool, root)
    expect(AttachmentBlob.isBlobUrl(movedDistinct.state.output)).toBe(true)
    expect(AttachmentBlob.isBlobUrl(movedDistinct.state.metadata.output)).toBe(true)
    expect(movedDistinct.state.metadata.output).not.toBe(movedDistinct.state.output)
    expect(isDeepStrictEqual(AttachmentBlob.hydratePart(movedDistinct, root), distinctTool)).toBe(true)

    // Completed tool without metadata.output also round-trips cleanly (synthetic outputPreview stripped).
    const noMetaOutputTool = {
      type: "tool",
      state: {
        status: "completed",
        output: largeOutput,
        metadata: { exit: 0 },
      },
    }
    const movedNoMeta = AttachmentBlob.externalizePart(noMetaOutputTool, root)
    expect((movedNoMeta.state.metadata as Record<string, unknown>).outputPreview).toBe(
      largeOutput.slice(0, AttachmentBlob.TOOL_OUTPUT_PREVIEW_CHARS),
    )
    expect(isDeepStrictEqual(AttachmentBlob.hydratePart(movedNoMeta, root), noMetaOutputTool)).toBe(true)

    // resolveDisplayOutput hydrates blobs, falls back to outputPreview, then MISSING_TOOL_OUTPUT_TEXT.
    expect(AttachmentBlob.resolveDisplayOutput(movedTool.state.output, movedTool.state.metadata, root)).toBe(largeOutput)
    const missingRef = `mimo-blob://${"e".repeat(64)}`
    expect(AttachmentBlob.resolveDisplayOutput(missingRef, { outputPreview: "preview text" }, root)).toBe("preview text")
    expect(AttachmentBlob.resolveDisplayOutput(missingRef, {}, root)).toBe(AttachmentBlob.MISSING_TOOL_OUTPUT_TEXT)
  })

  test("buildFileManifest readLabel and formatTranscript resolve externalized tool outputs without leaking mimo-blob://", () => {
    const root = AttachmentBlob.ROOT
    const lines = Array.from({ length: 1200 }, (_, i) => `${i + 10}: ${"x".repeat(40)}`).join("\n")
    const readOutput = `<path>/tmp/example/big.ts</path>\n<content>\n${lines}\n(Showing lines 10-1209 of 5000)\n</content>`
    expect(Buffer.byteLength(readOutput, "utf8")).toBeGreaterThan(AttachmentBlob.TOOL_OUTPUT_EXTERNALIZE_BYTES)

    const readPart = AttachmentBlob.externalizePart(
      {
        id: PartID.ascending(),
        sessionID: "ses_example" as never,
        messageID: "msg_example" as never,
        type: "tool" as const,
        callID: "call-read-big",
        tool: "read",
        state: {
          status: "completed" as const,
          input: { file_path: "/tmp/example/big.ts", offset: 10 },
          output: readOutput,
          title: "big.ts",
          metadata: { truncated: true },
          time: { start: 1, end: 2 },
        },
      },
      root,
    )
    expect(AttachmentBlob.isBlobUrl(readPart.state.output)).toBe(true)

    const manifest = buildFileManifest(
      [
        {
          info: {
            id: MessageID.ascending(),
            sessionID: "ses_example" as never,
            role: "assistant",
            parentID: MessageID.ascending(),
            providerID: ref.providerID,
            modelID: ref.modelID,
            mode: "build",
            agent: "build",
            path: { cwd: "/tmp/example", root: "/tmp/example" },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, completed: 2 },
          },
          parts: [readPart],
        },
      ],
      { worktree: "/tmp/example" },
    )
    expect(manifest).toContain("big.ts (read: lines 10-1209)")
    expect(manifest).not.toContain("read: full")

    const transcript = formatTranscript(
      { id: "ses_example", title: "Test", time: { created: 1, updated: 2 } },
      [
        {
          info: {
            id: "msg_example",
            sessionID: "ses_example",
            role: "assistant",
            parentID: "msg_parent",
            providerID: "test",
            modelID: "test-model",
            mode: "build",
            agent: "build",
            path: { cwd: "/tmp/example", root: "/tmp/example" },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, completed: 2 },
          } as never,
          parts: [readPart as never],
        },
      ],
      { thinking: false, toolDetails: true, assistantMetadata: false },
    )
    expect(transcript).toContain("Showing lines 10-1209")
    expect(transcript).not.toContain("mimo-blob://")
  })

  test("leaves non-inline URLs untouched and never treats a file:// URL as stored media", () => {
    const root = tmpRoot()
    const user = { mime: "image/png", url: pathToFileURL("/tmp/example/a.png").href }
    expect(AttachmentBlob.externalize(user, root)).toBe(user)
    expect(AttachmentBlob.hydrate(user, root)).toBe(user)
    expect(AttachmentBlob.isBlobUrl(user.url)).toBe(false)
    expect(AttachmentBlob.isBlobUrl("mimo-blob://not-a-hash")).toBe(false)
    const remote = { mime: "image/png", url: "https://example.com/a.png" }
    expect(AttachmentBlob.externalize(remote, root)).toBe(remote)
  })

  test("a corrupt or truncated blob reads as missing and is replaced on the next write", () => {
    const root = tmpRoot()
    const stored = AttachmentBlob.externalize({ mime: "image/png", url: PNG_URL }, root)
    const file = AttachmentBlob.blobPath(AttachmentBlob.referenceOf(stored.url)!, root)
    fs.chmodSync(file, 0o644)
    fs.writeFileSync(file, PNG.subarray(0, 10))
    expect(AttachmentBlob.hydrate(stored, root)).toEqual(stored)
    fs.chmodSync(file, 0o444)
    AttachmentBlob.put(PNG, root)
    expect(AttachmentBlob.hydrate(stored, root).url).toBe(PNG_URL)
    // Replaced in place: read-only again, and no temp file left behind.
    expect(fs.statSync(file).mode & 0o222).toBe(0)
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)])
  })

  test("payloads the request builders would reject are not laundered into blobs", () => {
    const root = tmpRoot()
    const mismatch = { mime: "image/jpeg", url: PNG_URL }
    expect(AttachmentBlob.externalize(mismatch, root)).toBe(mismatch)
    const malformed = { mime: "image/png", url: "data:image/png;base64,ab$cd===" }
    expect(AttachmentBlob.externalize(malformed, root)).toBe(malformed)
    const empty = { mime: "image/png", url: "data:image/png;base64," }
    expect(AttachmentBlob.externalize(empty, root)).toBe(empty)
    const caseMismatch = { mime: "image/png", url: PNG_URL.replace("image/png", "image/PNG") }
    expect(AttachmentBlob.externalize(caseMismatch, root)).toBe(caseMismatch)
    // Non-zero unused bits: decodes, but would not re-encode to the same text.
    const nonCanonical = { mime: "image/png", url: "data:image/png;base64,YWJjZB==" }
    expect(AttachmentBlob.externalize(nonCanonical, root)).toBe(nonCanonical)
  })

  test("a concurrent writer that already produced the blob wins without leaving temp files", () => {
    const root = tmpRoot()
    const first = AttachmentBlob.put(PNG, root)
    expect(AttachmentBlob.put(PNG, root)).toBe(first)
    const leftovers = fs.readdirSync(root, { recursive: true }).filter((name) => String(name).endsWith(".tmp"))
    expect(leftovers).toHaveLength(0)
  })

  test("a blob whose file is gone keeps its reference instead of throwing", () => {
    const root = tmpRoot()
    const stored = AttachmentBlob.externalize({ mime: "video/mp4", url: "data:video/mp4;base64,AAAA" }, root)
    removeTree(root)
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
    const malformed = { type: "tool", state: { status: "completed", attachments: [null, { mime: 1 }] } }
    expect(AttachmentBlob.mapFiles(malformed, fn).state.attachments).toEqual([null, { mime: 1 }])
    const running = { type: "tool", state: { status: "running" } }
    expect(AttachmentBlob.mapFiles(running, fn)).toBe(running)
    const text = { type: "text", text: PNG_URL }
    expect(AttachmentBlob.mapFiles(text, fn)).toBe(text)
  })
})

describe("stored media stay off machine-specific surfaces", () => {
  test("trajectory summarizes a stored blob like the data URL it replaced", () => {
    const root = AttachmentBlob.ROOT
    const stored = AttachmentBlob.externalize({ mime: "image/png", url: PNG_URL }, root)
    const part = serializePart({
      id: PartID.ascending(),
      sessionID: "ses_example" as never,
      messageID: "msg_example" as never,
      type: "file",
      mime: "image/png",
      filename: "a.png",
      url: stored.url,
    })
    expect(JSON.stringify(part)).toContain("[data-url:image/png:a.png]")
    expect(JSON.stringify(part)).not.toContain("mimo-blob:")
  })

  test("hydrate and hydrateAsync record freshly materialized data URLs in trustedUrls only for verified blobs", async () => {
    const root = AttachmentBlob.ROOT
    const stored = AttachmentBlob.externalize({ mime: "image/png", url: PNG_URL }, root)
    const missing = { mime: "image/png", url: "mimo-blob://sha256/" + "0".repeat(64) }
    const remote = { mime: "image/png", url: "https://example.com/a.png" }

    const syncTrusted = new Set<string>()
    const syncOut = AttachmentBlob.hydrate(stored, root, syncTrusted)
    AttachmentBlob.hydrate(missing, root, syncTrusted)
    AttachmentBlob.hydrate(remote, root, syncTrusted)
    expect(syncOut.url).toBe(PNG_URL)
    expect(syncTrusted.has(PNG_URL)).toBe(true)
    expect(syncTrusted.size).toBe(1)

    const asyncTrusted = new Set<string>()
    const asyncOut = await AttachmentBlob.hydrateAsync(stored, root, asyncTrusted)
    await AttachmentBlob.hydrateAsync(missing, root, asyncTrusted)
    await AttachmentBlob.hydrateAsync(remote, root, asyncTrusted)
    expect(asyncOut.url).toBe(PNG_URL)
    expect(asyncTrusted.has(PNG_URL)).toBe(true)
    expect(asyncTrusted.size).toBe(1)
  })
})

const it = testEffect(Layer.mergeAll(SessionNs.defaultLayer, SessionPrompt.defaultLayer, CrossSpawnSpawner.defaultLayer))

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

function storedFile(id: string) {
  return z.object({ mime: z.string(), url: z.string() }).parse(storedData(id))
}

describe("media and large tool outputs leave part rows", () => {
  it.live(
    "user files and tool attachments are stored as references and rebuilt only for the model request",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* SessionNs.Service
        const { info, userFile, tool } = yield* seed

        const fileRow = JSON.stringify(storedData(userFile.id))
        const toolRow = JSON.stringify(storedData(tool.id))
        expect(fileRow).not.toContain(";base64,")
        expect(fileRow).toContain("mimo-blob://")
        expect(toolRow).not.toContain(";base64,")
        expect(toolRow).toContain("mimo-blob://")

        const stored = yield* sessions.messages({ sessionID: info.id })
        const rendered = yield* Effect.promise(() => MessageV2.toModelMessages(stored, model))
        const body = JSON.stringify(rendered)
        const encoded = PNG.toString("base64")
        expect(body.split(encoded).length - 1).toBe(2)
      }),
    ),
  )

  it.live(
    "createUserMessage externalizes file: media, inline data: media, and resubmitted mimo-blob:// at source",
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        const sessions = yield* SessionNs.Service
        const promptSvc = yield* SessionPrompt.Service
        const info = yield* sessions.create({})

        const filePath = path.join(dir, "sample.png")
        fs.writeFileSync(filePath, PNG)

        const fromFile = yield* promptSvc.prompt({
          sessionID: info.id,
          noReply: true,
          model: ref,
          parts: [
            { type: "text", text: "from disk" },
            { type: "file", mime: "image/png", filename: "sample.png", url: pathToFileURL(filePath).href },
          ],
        })
        const filePart = fromFile.parts.find((p): p is MessageV2.FilePart => p.type === "file")
        expect(filePart).toBeDefined()
        expect(AttachmentBlob.isBlobUrl(filePart!.url)).toBe(true)

        const fromData = yield* promptSvc.prompt({
          sessionID: info.id,
          noReply: true,
          model: ref,
          parts: [
            { type: "text", text: "from clipboard" },
            { type: "file", mime: "image/png", filename: "paste.png", url: PNG_URL },
          ],
        })
        const dataPart = fromData.parts.find((p): p is MessageV2.FilePart => p.type === "file")
        expect(dataPart).toBeDefined()
        expect(dataPart!.url).toBe(filePart!.url)

        const resubmitted = yield* promptSvc.prompt({
          sessionID: info.id,
          noReply: true,
          model: ref,
          parts: [
            { type: "text", text: "resubmit" },
            { type: "file", mime: "image/png", filename: "paste.png", url: dataPart!.url },
          ],
        })
        const resubmittedPart = resubmitted.parts.find((p): p is MessageV2.FilePart => p.type === "file")
        expect(resubmittedPart).toBeDefined()
        expect(resubmittedPart!.url).toBe(filePart!.url)
      }),
    ),
  )

  it.live(
    "large completed tool outputs externalize, hydrate even under stripMedia, skip when compacted, and fall back when missing",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* SessionNs.Service
        const { info } = yield* seed
        const largeOutput = "tool-line-data\n".repeat(3000)
        expect(Buffer.byteLength(largeOutput, "utf8")).toBeGreaterThan(AttachmentBlob.TOOL_OUTPUT_EXTERNALIZE_BYTES)

        const msgsBefore = yield* sessions.messages({ sessionID: info.id })
        const assistant = msgsBefore.find((m) => m.info.role === "assistant")!
        const bigTool = yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: assistant.info.id,
          sessionID: info.id,
          type: "tool",
          callID: "call-big-output",
          tool: "bash",
          state: {
            status: "completed",
            input: { command: "cat huge.log" },
            output: largeOutput,
            title: "cat huge.log",
            metadata: { output: largeOutput },
            attachments: [
              {
                id: PartID.ascending(),
                sessionID: info.id,
                messageID: assistant.info.id,
                type: "file",
                mime: "image/png",
                url: PNG_URL,
              },
            ],
            time: { start: 10, end: 20 },
          },
        })

        const storedTool = storedData(bigTool.id) as unknown as {
          state: { output: string; metadata: Record<string, unknown> }
        }
        expect(AttachmentBlob.isBlobUrl(storedTool.state.output)).toBe(true)
        expect(AttachmentBlob.isBlobUrl(storedTool.state.metadata.output as string)).toBe(true)
        expect(storedTool.state.metadata.outputPreview).toBe(
          largeOutput.slice(0, AttachmentBlob.TOOL_OUTPUT_PREVIEW_CHARS),
        )

        // SQL history projection(true) never leaks mimo-blob:// and projection(false) carries outputPreview.
        const projectedPreview = Database.use((db) =>
          db.select(projection(true)).from(PartTable).where(eq(PartTable.id, bigTool.id as PartID)).get(),
        )
        expect(JSON.stringify(projectedPreview?.data)).not.toContain("mimo-blob://")
        expect(JSON.stringify(projectedPreview?.data)).toContain("tool-line-data")
        const projectedFull = Database.use((db) =>
          db.select(projection(false)).from(PartTable).where(eq(PartTable.id, bigTool.id as PartID)).get(),
        )
        expect(
          (projectedFull?.data as unknown as { state?: { metadata?: { outputPreview?: string } } })?.state?.metadata
            ?.outputPreview,
        ).toBe(largeOutput.slice(0, AttachmentBlob.TOOL_OUTPUT_PREVIEW_CHARS))

        // Also add a >32 KiB completed tool output WITHOUT metadata.output to test both shapes in export -> import.
        const largeOutputNoMeta = "no-meta-output-line\n".repeat(2500)
        yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: assistant.info.id,
          sessionID: info.id,
          type: "tool",
          callID: "call-big-output-no-meta",
          tool: "read",
          state: {
            status: "completed",
            input: { file_path: "/tmp/example/huge.txt" },
            output: largeOutputNoMeta,
            title: "huge.txt",
            metadata: { truncated: false },
            time: { start: 21, end: 22 },
          },
        })

        // Export -> re-import isDeepStrictEqual round-trip (same DB and fresh DB).
        const exportedData = captureExportData(info.id)
        expect(JSON.stringify(exportedData.messages)).not.toContain("mimo-blob://")
        storeImportedSession(exportedData.info, exportedData.messages, exportedData.queue)
        expect(isDeepStrictEqual(captureExportData(info.id), exportedData)).toBe(true)

        // stripMedia: true still hydrates tool text output while stripping media attachments.
        const loaded = yield* sessions.messages({ sessionID: info.id })
        const hydratedStripped = yield* Effect.promise(() => MessageV2.hydrateMedia(loaded, true))
        const hydratedTool = hydratedStripped
          .flatMap((m) => m.parts)
          .find((p): p is MessageV2.ToolPart => p.type === "tool" && p.id === bigTool.id)!
        expect(hydratedTool.state.status).toBe("completed")
        if (hydratedTool.state.status === "completed") {
          expect(hydratedTool.state.output).toBe(largeOutput)
          expect(AttachmentBlob.isBlobUrl(hydratedTool.state.attachments![0]!.url)).toBe(true)
        }

        // Export hydrates externalized tool output.
        const exported = JSON.stringify(exportedData.messages)
        expect(exported).toContain("tool-line-data")
        expect(exported).not.toContain(storedTool.state.output)

        // Missing tool output blob falls back cleanly instead of leaking mimo-blob:// to the LLM.
        const missingRef = `mimo-blob://${"f".repeat(64)}`
        const mutatedMissing = JSON.parse(JSON.stringify(storedData(bigTool.id)))
        mutatedMissing.state.output = missingRef
        Database.use((db) =>
          db.update(PartTable).set({ data: mutatedMissing }).where(eq(PartTable.id, bigTool.id as PartID)).run(),
        )
        const withMissing = yield* sessions.messages({ sessionID: info.id })
        const renderedMissing = yield* Effect.promise(() => MessageV2.toModelMessages(withMissing, model))
        const missingBody = JSON.stringify(renderedMissing)
        expect(missingBody).toContain(AttachmentBlob.MISSING_TOOL_OUTPUT_TEXT)
        expect(missingBody).not.toContain(missingRef)

        // Compacted tool output is NOT hydrated by hydrateMedia.
        const compacted = JSON.parse(JSON.stringify(storedTool))
        compacted.state.time.compacted = 30
        Database.use((db) =>
          db.update(PartTable).set({ data: compacted }).where(eq(PartTable.id, bigTool.id as PartID)).run(),
        )
        const withCompacted = yield* sessions.messages({ sessionID: info.id })
        const hydratedCompacted = yield* Effect.promise(() => MessageV2.hydrateMedia(withCompacted))
        const compactedPart = hydratedCompacted
          .flatMap((m) => m.parts)
          .find((p): p is MessageV2.ToolPart => p.type === "tool" && p.id === bigTool.id)!
        if (compactedPart.state.status === "completed") {
          expect(AttachmentBlob.isBlobUrl(compactedPart.state.output)).toBe(true)
        }
        const renderedCompacted = yield* Effect.promise(() => MessageV2.toModelMessages(withCompacted, model))
        expect(JSON.stringify(renderedCompacted)).toContain("[Old tool result content cleared]")
      }),
    ),
  )

  it.live(
    "a reference whose blob is gone never reaches the request: placeholder for tools, a note for user files",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* SessionNs.Service
        const { info, userFile, tool } = yield* seed
        const reference = `mimo-blob://${"0".repeat(64)}`
        // A user file can still carry a reference (handed back by a client); point both at a missing blob.
        Database.use((db) =>
          db.update(PartTable).set({ data: { ...storedFile(userFile.id), type: "file", filename: "pasted.png", url: reference } as never })
            .where(eq(PartTable.id, userFile.id as PartID)).run(),
        )
        const toolData = JSON.parse(JSON.stringify(storedData(tool.id)))
        toolData.state.attachments[0].url = reference
        Database.use((db) => db.update(PartTable).set({ data: toolData }).where(eq(PartTable.id, tool.id as PartID)).run())
        const messages = yield* sessions.messages({ sessionID: info.id })
        const rendered = yield* Effect.promise(() => MessageV2.toModelMessages(messages, model))
        const body = JSON.stringify(rendered)
        expect(body).toContain("pasted.png (stored content is no longer available)")
        expect(body).not.toContain(reference)
      }),
    ),
  )

  it.live(
    "hydrateMedia gives plugin transforms the data URLs they saw before",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* SessionNs.Service
        const { info } = yield* seed
        const messages = yield* sessions.messages({ sessionID: info.id })
        const hydrated = yield* Effect.promise(() => MessageV2.hydrateMedia(messages))
        const urls = hydrated.flatMap((message) =>
          message.parts.flatMap((part) => {
            if (part.type === "file") return [part.url]
            if (part.type === "tool" && part.state.status === "completed") return (part.state.attachments ?? []).map((file) => file.url)
            return []
          }),
        )
        expect(urls).toEqual([PNG_URL, PNG_URL])
      }),
    ),
  )

  it.live(
    "exports carry stored media inline, not local blob paths",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const { info } = yield* seed
        const exported = JSON.stringify(captureExportData(info.id).messages)
        expect(exported).not.toContain(AttachmentBlob.ROOT)
        expect(exported.split(PNG.toString("base64")).length - 1).toBe(2)
      }),
    ),
  )

  for (const workspaces of [false, true])
    it.live(
      `the live sync event carries stored tool media inline only for remote workspace sync (workspaces=${workspaces})`,
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const seen: unknown[] = []
          const listener = (event: GlobalEvent) => {
            const sync = event.payload.syncEvent as { type?: string; data?: unknown } | undefined
            if (sync?.type === "message.part.updated.1") seen.push(sync.data)
          }
          const original = Flag.MIMOCODE_EXPERIMENTAL_WORKSPACES
          Flag.MIMOCODE_EXPERIMENTAL_WORKSPACES = workspaces
          GlobalBus.on("event", listener)
          try {
            yield* seed
          } finally {
            GlobalBus.off("event", listener)
            Flag.MIMOCODE_EXPERIMENTAL_WORKSPACES = original
          }
          const tool = JSON.stringify(seen.filter((data) => JSON.stringify(data).includes('"type":"tool"')))
          if (workspaces) {
            expect(tool).toContain(PNG_URL)
            expect(tool).not.toContain("mimo-blob:")
          } else {
            // /global/event SSE and the TUI worker never receive the bytes.
            expect(tool).toContain("mimo-blob://")
            expect(tool).not.toContain(";base64,")
          }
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
          const inline = AttachmentBlob.hydratePart(data)
          Database.use((db) => db.update(PartTable).set({ data: inline }).where(eq(PartTable.id, id as PartID)).run())
        }
        legacy(userFile.id)
        legacy(tool.id)
        expect(JSON.stringify(storedData(userFile.id))).toContain(";base64,")
        expect(JSON.stringify(storedData(tool.id))).toContain(";base64,")

        // Also seed a legacy large completed tool output without any base64 marker.
        const largeLegacyId = PartID.ascending()
        const largeLegacyOutput = "legacy-large-output\n".repeat(2500)
        Database.use((db) => {
          const owner = db
            .select({ message_id: PartTable.message_id, session_id: PartTable.session_id })
            .from(PartTable)
            .where(eq(PartTable.id, tool.id))
            .get()!
          db.insert(PartTable)
            .values({
              id: largeLegacyId,
              message_id: owner.message_id,
              session_id: owner.session_id,
              time_created: 0,
              data: {
                type: "tool",
                callID: "call-legacy-big",
                tool: "bash",
                state: {
                  status: "completed",
                  input: {},
                  output: largeLegacyOutput,
                  title: "legacy",
                  metadata: {},
                  time: { start: 1, end: 2 },
                },
              } as never,
            })
            .run()
        })

        // Simulate a DB that already completed v1 (attachment_blob_migration empty),
        // then apply the v2 SQL migration so historical user file parts and >= 32 KiB
        // completed tool outputs are queued and migrated on upgrade.
        clearTestTable(AttachmentBlobMigrationTable)
        const v2Sql = fs.readFileSync(
          path.resolve(import.meta.dir, "../../migration/20261222000000_attachment_blob_migration_v2/migration.sql"),
          "utf8",
        )
        for (const stmt of v2Sql.split("--> statement-breakpoint")) {
          const trimmed = stmt.trim()
          if (trimmed) Database.Client().$client.exec(trimmed)
        }
        expect(Database.use((db) => db.select().from(AttachmentBlobMigrationTable).all())).toEqual([
          { version: BLOB_MIGRATION_VERSION, cursor: 0 },
        ])

        while (migrateBatch(Database.Client(), { budgetMs: 1000 })) {}
        expect(JSON.stringify(storedData(userFile.id))).not.toContain(";base64,")
        expect(JSON.stringify(storedData(userFile.id))).toContain("mimo-blob://")
        expect(JSON.stringify(storedData(tool.id))).not.toContain(";base64,")
        expect(AttachmentBlob.mapFiles(storedData(tool.id)!, (file) => AttachmentBlob.hydrate(file))).toEqual(
          AttachmentBlob.mapFiles(storedData(tool.id)!, (file) => ({ ...file, url: PNG_URL })),
        )
        const migratedLarge = storedData(largeLegacyId) as unknown as { state: { output: string } }
        expect(AttachmentBlob.isBlobUrl(migratedLarge.state.output)).toBe(true)
        expect(AttachmentBlob.hydratePart(migratedLarge).state.output).toBe(largeLegacyOutput)
        // Done is recorded in this database, not in a file shared by every database.
        expect(Database.use((db) => db.select().from(AttachmentBlobMigrationTable).all())).toEqual([])
        expect(migrateBatch(Database.Client(), { budgetMs: 1000 })).toBe(false)

        // More rows than one scan window, each batch on a budget no scan can meet:
        // every batch still moves forward and the scan finishes.
        const extra = Array.from({ length: SCAN_WINDOW * 2 + 5 }, () => PartID.ascending())
        Database.use((db) => {
          const owner = db.select({ message_id: PartTable.message_id, session_id: PartTable.session_id }).from(PartTable).where(eq(PartTable.id, tool.id)).get()!
          const data = AttachmentBlob.mapFiles(storedData(tool.id)!, (file) => ({ ...file, url: PNG_URL }))
          for (const id of extra)
            db.insert(PartTable).values({ id, message_id: owner.message_id, session_id: owner.session_id, time_created: 0, data }).run()
          db.insert(AttachmentBlobMigrationTable).values({ version: BLOB_MIGRATION_VERSION }).run()
        })
        let batches = 0
        while (migrateBatch(Database.Client(), { budgetMs: 0 })) {
          batches++
          if (batches > extra.length * 4) throw new Error("migration made no progress")
        }
        expect(extra.every((id) => !JSON.stringify(storedData(id)).includes(";base64,"))).toBe(true)
      }),
    ),
  )
})
