import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppLayer } from "../../src/effect/app-runtime"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"

const it = testEffect(Layer.mergeAll(AppLayer, CrossSpawnSpawner.defaultLayer, TestLLMServer.layer))

const parentModel = { providerID: ProviderID.make("test-parent"), modelID: ModelID.make("main") }
const groupModel = { providerID: ProviderID.make("test-delegate"), modelID: ModelID.make("family/worker") }
const group = "test-actor-group"
const groupRoute = "test-delegate/family/worker"

function provider(url: string, ...models: string[]) {
  return {
    npm: "@ai-sdk/openai-compatible",
    models: Object.fromEntries(
      models.map((id) => [id, { name: id, tool_call: true, limit: { context: 100_000, output: 10_000 } }]),
    ),
    options: { apiKey: "test-key", baseURL: url },
  }
}

const config = (url: string) => ({
  enabled_providers: [parentModel.providerID, groupModel.providerID],
  provider: {
    [parentModel.providerID]: provider(url, parentModel.modelID, "fallback"),
    [groupModel.providerID]: provider(url, groupModel.modelID),
  },
  // An accidental default fallback must not satisfy either receipt assertion.
  model: "test-parent/fallback",
  model_groups: { [group]: groupRoute },
  agent: { general: { completionGate: false } },
})

const childPrompt = "ACTOR-RECEIPT-CHILD: Report that the check is complete."
const task = { description: "Check the receipt fixture", prompt: childPrompt, subagent_type: "general" }

describe("persisted actor model receipt", () => {
  for (const { name, operation, expected, mention } of [
    {
      name: "explicit @general still launches with autonomous delegation disabled",
      operation: { action: "run", ...task },
      expected: parentModel,
      mention: true,
    },
    {
      name: "spawn with no model records the parent turn's route",
      operation: { action: "spawn", ...task },
      expected: parentModel,
    },
    {
      name: "run with a group records the resolved route without rewriting the alias",
      operation: { action: "run", model: group, ...task },
      expected: groupModel,
    },
  ]) {
    it.live(name, () =>
      provideTmpdirServer(
        ({ llm }) => Effect.gen(function* () {
          const sessions = yield* Session.Service
          const prompt = yield* SessionPrompt.Service
          const parent = yield* sessions.create({
            title: "Actor receipt fixture",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          })
          const input = { operation }
          yield* llm.tool("actor", input)
          yield* llm.textMatch(({ body }) => {
            const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined
            return last?.role === "user" && JSON.stringify(last.content).includes(childPrompt)
          }, "Child check complete.")
          yield* llm.text("Parent check complete.")

          yield* prompt.prompt({
            sessionID: parent.id,
            agent: "build",
            model: parentModel,
            parts: [
              ...(mention ? [{ type: "agent" as const, name: "general" }] : []),
              { type: "text", text: "Delegate a receipt check." },
            ],
          })

          // Read the recorded tool part from SQLite, not from the prompt result.
          const messages = yield* sessions.messages({ sessionID: parent.id, agentID: "main" })
          const part = messages
            .flatMap((message) => message.parts)
            .find((part) => part.type === "tool" && part.tool === "actor")
          expect(part).toMatchObject({ state: { status: "completed" } })
          if (part?.type !== "tool" || part.state.status !== "completed") return
          expect(part.state.input).toStrictEqual(input)
          expect(part.state.metadata).toMatchObject({ sessionId: parent.id, actorId: expect.any(String) })
          expect(part.state.metadata.model).toEqual(expected)
        }),
        {
          git: true,
          config: (url) => ({ ...config(url), experimental: mention ? { enable_actor_tool: false } : {} }),
        },
      ),
    )
  }
})
