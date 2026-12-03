import { describe, expect, afterEach } from "bun:test"
import { Effect, Layer } from "effect"
import path from "path"
import { Agent } from "../../src/agent/agent"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import { Instance } from "../../src/project/instance"
import { SessionID, MessageID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { ReadImageTool } from "../../src/tool/read-media"
import { Truncate } from "../../src/tool"
import { Tool } from "../../src/tool"
import { provideInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { ProviderTest } from "../fake/provider"

// 1px PNG
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
)

afterEach(async () => {
  await Instance.disposeAll()
})

const nonVisionModel = ProviderTest.model({
  id: ModelID.make("text-1"),
  providerID: ProviderID.make("acme"),
  capabilities: {
    toolcall: true,
    attachment: false,
    reasoning: false,
    temperature: true,
    interleaved: false,
    input: { text: true, image: false, audio: false, video: false, pdf: false },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
  },
})

const visionModel = ProviderTest.model({
  id: ModelID.make("vision-1"),
  providerID: ProviderID.make("acme"),
  capabilities: {
    toolcall: true,
    attachment: true,
    reasoning: false,
    temperature: true,
    interleaved: false,
    input: { text: true, image: true, audio: false, video: false, pdf: true },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
  },
})

const nonVisionRef = `${nonVisionModel.providerID}/${nonVisionModel.id}`

// The catalog contains a vision model even if the explicit preference points elsewhere.
const bothModelsInfo = ProviderTest.info(
  { id: ProviderID.make("acme"), models: { [visionModel.id]: visionModel, [nonVisionModel.id]: nonVisionModel } },
  visionModel,
)

const ctxFor = (model: typeof nonVisionModel): Tool.Context => ({
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make(""),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [
    {
      info: {
        id: MessageID.make(""),
        sessionID: SessionID.make("ses_test"),
        role: "user" as const,
        time: { created: 0 },
        agent: "build",
        model: { providerID: model.providerID, modelID: model.id },
      },
      parts: [],
    },
  ],
  metadata: () => Effect.void,
  ask: () => Effect.void,
})

// ctx whose last user message references a modelID the fake provider does not know,
// so getModel raises a defect (Effect.die) and read_image must degrade to non-vision.
const ctxUnknownModel: Tool.Context = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make(""),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [
    {
      info: {
        id: MessageID.make(""),
        sessionID: SessionID.make("ses_test"),
        role: "user" as const,
        time: { created: 0 },
        agent: "build",
        model: { providerID: visionModel.providerID, modelID: ModelID.make("nonexistent-model") },
      },
      parts: [],
    },
  ],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

// ctx with no user message carrying a model, so modelRef is undefined.
const ctxNoModel: Tool.Context = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make(""),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

// The @file path: messages is empty and the active model is supplied via
// extra.model (the same contract the @file path uses for read). ctx.messages alone would
// resolve undefined → wrongly report "no vision support" for a vision model.
const ctxExtraModel = (model: typeof visionModel): Tool.Context => ({
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make(""),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  extra: { model },
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
})

const baseLayers = Layer.mergeAll(
  Agent.defaultLayer,
  AppFileSystem.defaultLayer,
  CrossSpawnSpawner.defaultLayer,
  Truncate.defaultLayer,
)

const nonVision = testEffect(
  Layer.mergeAll(
    baseLayers,
    ProviderTest.fake({
      model: nonVisionModel,
      info: bothModelsInfo,
      // An explicit vision_model can refer to an existing text-only model.
      getVisionModel: Effect.fn("NonVisionHarness.getVisionModel")(() => Effect.succeed(nonVisionModel)),
    }).layer,
  ),
)
const vision = testEffect(Layer.mergeAll(baseLayers, ProviderTest.fake({ model: visionModel }).layer))

const put = Effect.fn("ReadVisionTest.put")(function* (p: string, content: Buffer) {
  const fs = yield* AppFileSystem.Service
  yield* fs.writeWithDirs(p, content)
})

const runRead = Effect.fn("ReadVisionTest.run")(function* (dir: string, file: string, ctx: Tool.Context) {
  const tool = yield* (yield* ReadImageTool).init()
  return yield* provideInstance(dir)(tool.execute({ file_path: file }, ctx))
})

describe("tool.read_image vision harness", () => {
  nonVision.live("non-vision model reading an image returns a warning and no attachment", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const file = path.join(dir, "image.png")
      yield* put(file, PNG)

      const result = yield* runRead(dir, file, ctxFor(nonVisionModel))
      expect(result.attachments).toBeUndefined()
      expect(result.output).toContain("no vision support")
      expect(result.output).not.toContain(nonVisionRef)
      expect(result.output).toContain("actor models --vision")
      expect(result.output).toContain("switch to a model that supports image input or delegate to a vision-capable subagent")
      expect(result.output).toContain("Use OCR if you only need the text")
      expect(result.output).not.toContain("--model ")
    }),
  )

  vision.live("vision model reading an image returns an image attachment", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const file = path.join(dir, "image.png")
      yield* put(file, PNG)

      const result = yield* runRead(dir, file, ctxFor(visionModel))
      expect(result.attachments?.[0].mime.startsWith("image/")).toBe(true)
    }),
  )

  vision.live("unresolvable model on last user message degrades to non-vision instead of crashing", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const file = path.join(dir, "image.png")
      yield* put(file, PNG)

      const result = yield* runRead(dir, file, ctxUnknownModel)
      expect(result.attachments).toBeUndefined()
      expect(result.output).toContain("no vision support")
    }),
  )

  vision.live("no user model on messages treats the model as non-vision", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const file = path.join(dir, "image.png")
      yield* put(file, PNG)

      const result = yield* runRead(dir, file, ctxNoModel)
      expect(result.attachments).toBeUndefined()
      expect(result.output).toContain("no vision support")
    }),
  )

  // Regression: the @file path passes messages: [] and the model via extra.model.
  // Resolving from ctx.messages alone wrongly reported "no vision support" for a
  // vision model referencing an image (e.g. autocomplete @image.png).
  vision.live("vision model supplied via extra.model returns the image attachment", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const file = path.join(dir, "image.png")
      yield* put(file, PNG)

      const result = yield* runRead(dir, file, ctxExtraModel(visionModel))
      expect(result.attachments?.[0].mime.startsWith("image/")).toBe(true)
    }),
  )

  vision.live("non-vision model supplied via extra.model returns the warning", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const file = path.join(dir, "image.png")
      yield* put(file, PNG)

      const result = yield* runRead(dir, file, ctxExtraModel(nonVisionModel))
      expect(result.attachments).toBeUndefined()
      expect(result.output).toContain("no vision support")
    }),
  )
})
