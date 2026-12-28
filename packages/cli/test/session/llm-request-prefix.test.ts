import { describe, expect, test } from "bun:test"
import { Layer, ManagedRuntime } from "effect"
import { Instance } from "../../src/project/instance"
import { Session as SessionNs } from "../../src/session"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID } from "../../src/session/schema"
import { ProviderID, ModelID } from "../../src/provider/schema"
import { buildLLMRequestPrefix } from "../../src/session/llm-request-prefix"
import { ToolRegistry } from "../../src/tool"
import { Log } from "../../src/util"
import { tmpdir } from "../fixture/fixture"
import { ProviderTest } from "../fake/provider"
import type { Agent } from "../../src/agent/agent"

void Log.init({ print: false })

function makeAgent(): Agent.Info {
  return {
    name: "build",
    mode: "primary",
    options: {},
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
  } satisfies Agent.Info
}

const testLayer = Layer.mergeAll(SessionNs.defaultLayer, LLM.defaultLayer, ToolRegistry.defaultLayer)

async function withServices(
  directory: string,
  fn: (
    rt: ManagedRuntime.ManagedRuntime<SessionNs.Service | LLM.Service | ToolRegistry.Service, never>,
  ) => Promise<void>,
) {
  return Instance.provide({
    directory,
    fn: async () => {
      const rt = ManagedRuntime.make(testLayer)
      try {
        await fn(rt)
      } finally {
        await rt.dispose()
        await Instance.dispose()
      }
    },
  })
}

describe("buildLLMRequestPrefix", () => {
  const ref = { providerID: ProviderID.make("test"), modelID: ModelID.make("test") }

  test("two consecutive calls with identical inputs produce deep-equal output", async () => {
    await using tmp = await tmpdir({ git: true })
    await withServices(tmp.path, async (rt) => {
      // Create a session
      const session = await rt.runPromise(SessionNs.Service.use((svc) => svc.create({})))

      // Insert a user message
      const userID = MessageID.ascending()
      await rt.runPromise(
        SessionNs.Service.use((svc) =>
          svc.updateMessage({
            id: userID,
            sessionID: session.id,
            role: "user",
            time: { created: Date.now() },
            agent: "build",
            model: ref,
            tools: {},
          }),
        ),
      )
      await rt.runPromise(
        SessionNs.Service.use((svc) =>
          svc.updatePart({
            id: PartID.ascending(),
            sessionID: session.id,
            messageID: userID,
            type: "text",
            text: "hello",
          }),
        ),
      )

      const msgs = await rt.runPromise(SessionNs.Service.use((svc) => svc.messages({ sessionID: session.id })))

      // Use a fake model so no real provider config is required
      const model = ProviderTest.model({ id: ref.modelID, providerID: ref.providerID })
      const agent = makeAgent()

      // Call twice with identical inputs
      const a = await rt.runPromise(
        buildLLMRequestPrefix({
          sessionID: session.id,
          agent,
          model,
          msgs,
          additions: [],
        }),
      )
      const b = await rt.runPromise(
        buildLLMRequestPrefix({
          sessionID: session.id,
          agent,
          model,
          msgs,
          additions: [],
        }),
      )

      expect(a.system).toEqual(b.system)
      expect(JSON.stringify(a.tools)).toEqual(JSON.stringify(b.tools))
      expect(a.inheritedMessages).toEqual(b.inheritedMessages)
    })
  })

  test("inheritedMessages grows monotonically and prefix-aligns as msgs grow", async () => {
    await using tmp = await tmpdir({ git: true })
    await withServices(tmp.path, async (rt) => {
      const session = await rt.runPromise(SessionNs.Service.use((svc) => svc.create({})))

      const parentID = MessageID.ascending()
      for (let i = 0; i < 3; i++) {
        const id = i === 0 ? parentID : MessageID.ascending()
        const base = { id, sessionID: session.id, time: { created: Date.now() + i }, agent: "build" }
        const info: MessageV2.Info = i === 0
          ? { ...base, role: "user", model: ref }
          : {
              ...base,
              ...ref,
              role: "assistant",
              parentID,
              mode: "build",
              path: { cwd: tmp.path, root: tmp.path },
              cost: 0,
              tokens: { input: i, output: i, reasoning: 0, cache: { read: 0, write: 0 } },
            }
        await rt.runPromise(SessionNs.Service.use((svc) => svc.updateMessage(info)))
        await rt.runPromise(
          SessionNs.Service.use((svc) =>
            svc.updatePart({
              id: PartID.ascending(),
              sessionID: session.id,
              messageID: id,
              type: "text",
              text: `m${i}`,
            }),
          ),
        )
      }

      const allMsgs = await rt.runPromise(SessionNs.Service.use((svc) => svc.messages({ sessionID: session.id })))
      const agent = makeAgent()
      const model = ProviderTest.model({ id: ref.modelID, providerID: ref.providerID })

      // Simulate three runLoop iterations: msgs grows 1 → 2 → 3
      const r1 = await rt.runPromise(
        buildLLMRequestPrefix({
          sessionID: session.id,
          agent,
          model,
          msgs: allMsgs.slice(0, 1),
          additions: [],
        }),
      )
      const r2 = await rt.runPromise(
        buildLLMRequestPrefix({
          sessionID: session.id,
          agent,
          model,
          msgs: allMsgs.slice(0, 2),
          additions: [],
        }),
      )
      const r3 = await rt.runPromise(
        buildLLMRequestPrefix({
          sessionID: session.id,
          agent,
          model,
          msgs: allMsgs.slice(0, 3),
          additions: [],
        }),
      )

      // Monotonic length growth
      expect(r1.inheritedMessages.length).toBeLessThan(r2.inheritedMessages.length)
      expect(r2.inheritedMessages.length).toBeLessThan(r3.inheritedMessages.length)

      // Full prefix containment — earlier results are prefixes of later ones.
      // This catches re-introduction of slicing (which would chop the early
      // messages) and confirms toModelMessages output is deterministic for
      // a stable msgs prefix.
      expect(r2.inheritedMessages.slice(0, r1.inheritedMessages.length)).toEqual(r1.inheritedMessages)
      expect(r3.inheritedMessages.slice(0, r2.inheritedMessages.length)).toEqual(r2.inheritedMessages)
    })
  })

  test("includeTools: false returns identical system and messages while skipping tool schema generation", async () => {
    await using tmp = await tmpdir({ git: true })
    await withServices(tmp.path, async (rt) => {
      const session = await rt.runPromise(SessionNs.Service.use((svc) => svc.create({})))
      const userID = MessageID.ascending()
      await rt.runPromise(
        SessionNs.Service.use((svc) =>
          svc.updateMessage({
            id: userID,
            sessionID: session.id,
            role: "user",
            time: { created: Date.now() },
            agent: "build",
            model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
            tools: {},
            mode: "",
          } as unknown as MessageV2.Info),
        ),
      )
      await rt.runPromise(
        SessionNs.Service.use((svc) =>
          svc.updatePart({
            id: PartID.ascending(),
            sessionID: session.id,
            messageID: userID,
            type: "text",
            text: "prefix without tools",
          }),
        ),
      )
      const msgs = await rt.runPromise(SessionNs.Service.use((svc) => svc.messages({ sessionID: session.id })))
      const agent = makeAgent()
      const model = ProviderTest.model()

      const full = await rt.runPromise(
        buildLLMRequestPrefix({
          sessionID: session.id,
          agent,
          model,
          msgs,
          additions: ["extra-system"],
        }),
      )
      const withoutTools = await rt.runPromise(
        buildLLMRequestPrefix({
          sessionID: session.id,
          agent,
          model,
          msgs,
          additions: ["extra-system"],
          includeTools: false,
        }),
      )

      expect(Object.keys(full.tools).length).toBeGreaterThan(0)
      expect(withoutTools.tools).toEqual({})
      expect(withoutTools.system).toEqual(full.system)
      expect(withoutTools.inheritedMessages).toEqual(full.inheritedMessages)
    })
  })
})
