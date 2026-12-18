import { afterEach, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { ActorRegistry } from "../../src/actor/registry"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { Memory } from "../../src/memory"
import { Instance } from "../../src/project/instance"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Session } from "../../src/session"
import { SessionCheckpoint } from "../../src/session/checkpoint"
import { MessageID, PartID } from "../../src/session/schema"
import { TaskRegistry } from "../../src/task/registry"
import { Token } from "../../src/util"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await Instance.disposeAll()
})

const it = testEffect(
  Layer.mergeAll(
    CrossSpawnSpawner.defaultLayer,
    Bus.layer,
    Config.defaultLayer,
    Memory.defaultLayer,
    Session.defaultLayer,
    TaskRegistry.defaultLayer,
    ActorRegistry.defaultLayer,
    SessionCheckpoint.defaultLayer,
  ),
)

describe("checkpoint verbatim user message truncation with UTF-8 token estimate", () => {
  it.live("truncates long CJK and emoji user messages within budget without negative elision or split surrogates", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const sess = yield* session.create({ title: "cjk truncate" })

        const cjkBody = `HEAD_CJK_${"中".repeat(4000)}_TAIL_CJK`
        const emojiBody = `HEAD_EMOJI_${"🚀".repeat(3000)}_TAIL_EMOJI`

        for (const text of [cjkBody, emojiBody]) {
          const msg = yield* session.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: sess.id,
            agent: "build",
            model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model") },
            time: { created: Date.now() },
          })
          yield* session.updatePart({
            id: PartID.ascending(),
            messageID: msg.id,
            sessionID: sess.id,
            type: "text",
            text,
          })
        }

        const rendered = yield* cp.renderRebuildContext(sess.id)
        expect(rendered.text).toContain("HEAD_CJK_")
        expect(rendered.text).toContain("_TAIL_CJK")
        expect(rendered.text).toContain("HEAD_EMOJI_")
        expect(rendered.text).toContain("_TAIL_EMOJI")

        const matches = [...rendered.text.matchAll(/\[…elided (-?\d+) tokens;/g)]
        expect(matches).toHaveLength(2)
        for (const match of matches) {
          expect(Number(match[1])).toBeGreaterThan(0)
        }

        // Neither truncated message may contain an unpaired UTF-16 surrogate
        expect(rendered.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
        // Total rendered context must be far smaller than the raw combined 6000+ tokens
        expect(Token.estimate(rendered.text)).toBeLessThan(4500)
      }),
    ),
  )
})
