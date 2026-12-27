import { afterEach, beforeAll, describe, expect } from "bun:test"
import { Deferred, Effect, Layer } from "effect"
import z from "zod"
import { schema as transformSchema } from "../../src/provider/transform"
import { Agent } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import { Provider } from "../../src/provider"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { Instance } from "../../src/project/instance"
import { Inbox } from "../../src/inbox"
import { Session } from "../../src/session"
import { MessageV2 } from "../../src/session/message-v2"
import type { SessionPrompt } from "../../src/session/prompt"
import { SessionCheckpoint } from "../../src/session/checkpoint"
import { MessageID, PartID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { ActorTool, type ActorPromptOps } from "../../src/tool/actor"
import { ActorRegistry } from "../../src/actor/registry"
import { TaskRegistry } from "../../src/task/registry"
import { ActorWaiter } from "../../src/actor/waiter"
import { spawnRef } from "../../src/actor/spawn-ref"
import type { SpawnInput, AgentOutcome } from "../../src/actor/spawn"
import { Team } from "../../src/team"
import { Truncate } from "../../src/tool"
import { ToolRegistry } from "../../src/tool"
import { RecoverableError } from "../../src/tool/recoverable"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

let prevSpawnRef: typeof spawnRef.current
beforeAll(() => {
  prevSpawnRef = spawnRef.current
})

describe("Actor tool subagent messaging", () => {
  it.live("routes text both ways in one session and rejects invalid destinations and nested delegation", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const { chat, assistant } = yield* seed()
        const other = yield* (yield* Session.Service).create()
        const registry = yield* ActorRegistry.Service
        const def = yield* (yield* ActorTool).init()
        const agents = ["general", "explore"]
        for (const agent of agents) {
          yield* registry.register({
            sessionID: chat.id, actorID: agent + "-1", agent, mode: "subagent", parentActorID: "main",
            description: agent, contextMode: "none", background: true, lifecycle: "ephemeral",
          })
        }
        for (const [index, agent] of agents.entries()) {
          const actorID = agent + "-1"
          const receiver = agents[1 - index] + "-1"
          const ctx = {
            sessionID: chat.id, messageID: assistant.id, agent, actorID,
            abort: new AbortController().signal, messages: [], metadata: () => Effect.void,
            ask: () => Effect.void, extra: { fromExec: index === 1 },
          }
          const send = { action: "send" as const, to_actor_id: receiver, content: "test message" }
          const result = yield* def.execute({ operation: send }, ctx)
          const message = MessageV2.get({ sessionID: chat.id, messageID: result.metadata.inputMessageID })
          expect(message.info).toMatchObject({
            agentID: receiver, provenance: { source: "agent", senderActorID: actorID, senderSessionID: chat.id },
          })
          expect(message.parts[0]).toMatchObject({ text: expect.stringContaining("test message") })
          for (const operation of [
            { ...send, to_session_id: other.id, to_actor_id: "main" },
            { ...send, type: "actor_notification" },
            { ...send, to_actor_id: actorID },
          ]) {
            expect((yield* Effect.exit(def.execute({ operation }, ctx)))._tag).toBe("Failure")
          }
          for (const action of ["spawn", "run"] as const) {
            const operation = { action, description: "nested", prompt: "nested", subagent_type: "general" }
            const exit = yield* Effect.exit(def.execute({ operation }, {
              ...ctx, mentionedAgents: ["general"], extra: { ...ctx.extra, bypassAgentCheck: true },
            }))
            expect(exit._tag).toBe("Failure")
            if (exit._tag === "Failure") expect(String(exit.cause)).toContain("Subagents can only use actor send")
          }
        }
      }).pipe(Effect.provide(Inbox.defaultLayer)),
    ),
  )

  it.live("subagent calling spawn via exec receives RecoverableError", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        yield* installMockSpawn()
        const { chat, assistant } = yield* seed()
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const exit = yield* Effect.exit(def.execute(
          {
            operation: {
              action: "spawn",
              description: "nested spawn attempt",
              prompt: "should be blocked",
              subagent_type: "general",
            },
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "general",
            abort: new AbortController().signal,
            extra: { fromExec: true },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        ))

        expect(exit._tag).toBe("Failure")
        if (exit._tag === "Failure") {
          const causeStr = String(exit.cause)
          expect(causeStr).toContain("Subagents can only use actor send")
        }
      }),
    ),
  )

  it.live("subagent calling send via exec is allowed", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const { chat, assistant } = yield* seed()
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "send",
              to_actor_id: "main",
              content: "hello",
            },
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "general",
            actorID: "general-1",
            abort: new AbortController().signal,
            extra: { fromExec: true },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        expect(result.title).toBe("Sent to main")
        expect(result.metadata.inboxID).toBeString()
        expect(result.metadata).toMatchObject({
          receiver_actor_id: "main",
          receiver_session_id: chat.id,
        })
        const message = MessageV2.get({ sessionID: chat.id, messageID: result.metadata.inputMessageID })
        expect(message.info).toMatchObject({
          role: "user",
          agentID: "main",
          provenance: { source: "agent", senderSessionID: chat.id, senderActorID: "general-1" },
        })
        expect(message.parts).toEqual([
          expect.objectContaining({ type: "text", synthetic: true, text: expect.stringContaining("hello") }),
        ])
        expect(message.parts[0]).toMatchObject({ text: expect.stringContaining(`<inbox from="${chat.id}:general-1"`) })
      }).pipe(Effect.provide(Inbox.defaultLayer)),
    ),
  )

  it.live("primary agent calling spawn via exec is not blocked", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        yield* installMockSpawn()
        const { chat, assistant } = yield* seed()
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "spawn",
              description: "legitimate spawn",
              prompt: "go do something",
              subagent_type: "general",
            },
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { fromExec: true },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        expect(result.metadata.sessionId).toBe(chat.id)
      }),
    ),
  )
})

afterEach(async () => {
  spawnRef.current = prevSpawnRef
  await Instance.disposeAll()
})

// Mock Actor.spawn that simulates the spawn lifecycle using ActorRegistry + Bus
// so tests can exercise the actor tool without the full Actor.layer graph.
function installMockSpawn(onSpawn?: (input: SpawnInput) => void, result: AgentOutcome = { status: "success", finalText: "done" }) {
  return Effect.gen(function* () {
    const actorReg = yield* ActorRegistry.Service

    spawnRef.current = {
      spawn: (input: SpawnInput) =>
        Effect.gen(function* () {
          onSpawn?.(input)
          const actorID = yield* actorReg.allocateActorID(input.sessionID, input.agentType)
          yield* actorReg.register({
            sessionID: input.sessionID,
            actorID,
            mode: input.mode,
            parentActorID: input.parentActorID,
            agent: input.agentType,
            description: input.description ?? input.agentType,
            contextMode: input.context,
            background: input.background,
            lifecycle: "ephemeral",
            tools: input.tools,
          })
          yield* actorReg.updateStatus(input.sessionID, actorID, { status: "running" }).pipe(Effect.ignore)

          const outcome = yield* Deferred.make<AgentOutcome>()

          // Synchronously complete the actor so waiter.wait resolves immediately.
          yield* actorReg.updateStatus(input.sessionID, actorID, { status: "idle", lastOutcome: result.status }).pipe(Effect.ignore)
          yield* Deferred.succeed(outcome, result)

          return { actorID, sessionID: input.sessionID, outcome }
        }),
      cancel: () => Effect.void,
      getForkContext: () => Effect.succeed(undefined),
    }
  })
}

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

const it = testEffect(
  Layer.mergeAll(
    Agent.defaultLayer,
    Bus.defaultLayer,
    Config.defaultLayer,
    Provider.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Session.defaultLayer,
    Truncate.defaultLayer,
    ToolRegistry.defaultLayer,
    ActorRegistry.defaultLayer,
    ActorWaiter.layer.pipe(Layer.provide(Bus.defaultLayer), Layer.provide(ActorRegistry.defaultLayer), Layer.provide(Session.defaultLayer)),
    Team.defaultLayer,
    SessionCheckpoint.defaultLayer,
    TaskRegistry.defaultLayer,
  ),
)

const seed = Effect.fn("ActorToolTest.seed")(function* (title = "Pinned") {
  const session = yield* Session.Service
  const chat = yield* session.create({ title })
  const user = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID: chat.id,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  const assistant: MessageV2.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: user.id,
    sessionID: chat.id,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
  }
  yield* session.updateMessage(assistant)
  return { chat, assistant }
})

function stubOps(opts?: { onPrompt?: (input: SessionPrompt.PromptInput) => void; text?: string }): ActorPromptOps {
  return {
    cancel() {},
    resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
    prompt: (input) =>
      Effect.sync(() => {
        opts?.onPrompt?.(input)
        return reply(input, opts?.text ?? "done")
      }),
  }
}

function reply(input: SessionPrompt.PromptInput, text: string): MessageV2.WithParts {
  const id = MessageID.ascending()
  return {
    info: {
      id,
      role: "assistant",
      parentID: input.messageID ?? MessageID.ascending(),
      sessionID: input.sessionID,
      mode: input.agent ?? "general",
      agent: input.agent ?? "general",
      cost: 0,
      path: { cwd: "/tmp", root: "/tmp" },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: input.model?.modelID ?? ref.modelID,
      providerID: input.model?.providerID ?? ref.providerID,
      time: { created: Date.now() },
      finish: "stop",
    },
    parts: [
      {
        id: PartID.ascending(),
        messageID: id,
        sessionID: input.sessionID,
        type: "text",
        text,
      },
    ],
  }
}

describe("tool.actor", () => {
  it.live("description sorts subagents by name and is stable across calls", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const agent = yield* Agent.Service
          const build = yield* agent.get("build")
          const registry = yield* ToolRegistry.Service
          const get = Effect.fnUntraced(function* () {
            const tools = yield* registry.tools({ ...ref, agent: build })
            return tools.find((tool) => tool.id === ActorTool.id)?.description ?? ""
          })
          const first = yield* get()
          const second = yield* get()

          expect(first).toBe(second)

          const alpha = first.indexOf("- alpha: Alpha agent")
          const explore = first.indexOf("- explore:")
          const general = first.indexOf("- general:")
          const zebra = first.indexOf("- zebra: Zebra agent")

          expect(alpha).toBeGreaterThan(-1)
          expect(explore).toBeGreaterThan(alpha)
          expect(general).toBeGreaterThan(explore)
          expect(zebra).toBeGreaterThan(general)
        }),
      {
        config: {
          experimental: { enable_actor_tool: true },
          agent: {
            zebra: {
              description: "Zebra agent",
              mode: "subagent",
            },
            alpha: {
              description: "Alpha agent",
              mode: "subagent",
            },
          },
        },
      },
    ),
  )

  it.live("description hides denied subagents for the caller", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const agent = yield* Agent.Service
          const build = yield* agent.get("build")
          const registry = yield* ToolRegistry.Service
          const check = Effect.fnUntraced(function* (mentionedAgents: string[]) {
            const tools = yield* registry.tools({ ...ref, agent: build, mentionedAgents })
            const actor = tools.find((tool) => tool.id === ActorTool.id)
            if (!actor) throw new Error("missing actor")
            for (const [name, allowed] of [["alpha", true], ["mixed", false], ["zebra", mentionedAgents.includes("zebra")]] as const) {
              expect(actor.description.includes(`- ${name}:`)).toBe(allowed)
              for (const action of ["spawn", "run"]) {
                const operation = { action, subagent_type: name, description: "inspect", prompt: "inspect" }
                expect(actor.parameters.safeParse({ operation }).success).toBe(allowed)
              }
            }
          })
          yield* check([])
          yield* check(["zebra"])
        }),
      {
        config: {
          experimental: { enable_actor_tool: true },
          permission: {
            task: { alpha: "deny" },
            actor: { "*": "allow", zebra: "deny" },
          },
          agent: {
            mixed: { mode: "all", description: "Mixed agent" },
            zebra: {
              description: "Zebra agent",
              mode: "subagent",
            },
            alpha: {
              description: "Alpha agent",
              mode: "subagent",
            },
          },
        },
      },
    ),
  )

  const checkMentions = (disabled: boolean) =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        yield* installMockSpawn()
        const { chat, assistant } = yield* seed()
        const tool = yield* ActorTool
        const def = yield* tool.init()
        const calls: unknown[] = []

        const exec = (extra?: Record<string, unknown>, mentionedAgents?: string[]) =>
          def.execute(
            {
              operation: {
                action: "run",
                description: "inspect bug",
                prompt: "look into the cache key path",
                subagent_type: "general",
              },
            },
            {
              sessionID: chat.id,
              messageID: assistant.id,
              agent: "build",
              abort: new AbortController().signal,
              extra: { ...extra },
              mentionedAgents,
              messages: [],
              metadata: () => Effect.void,
              ask: (input) =>
                Effect.sync(() => {
                  calls.push(input)
                }),
            },
          )

        yield* exec()
        yield* exec({ bypassAgentCheck: true })
        yield* exec({ bypassAgentCheck: true }, ["general"])
        expect(calls).toHaveLength(1)
        expect(calls[0]).toEqual({
          permission: "actor",
          patterns: ["general"],
          always: ["*"],
          metadata: {
            description: "inspect bug",
            subagent_type: "general",
          },
        })

        const other = yield* Effect.exit(exec({ bypassAgentCheck: true }, ["explore"]))
        if (disabled) {
          expect(other._tag).toBe("Failure")
          if (other._tag === "Failure") expect(String(other.cause)).toContain("Only explicitly mentioned agents")
          expect(calls).toHaveLength(1)
        } else {
          expect(other._tag).toBe("Success")
          expect(calls).toHaveLength(2)
          expect(calls[1]).toEqual(calls[0])
        }
      }),
      { config: { experimental: disabled ? { enable_actor_tool: false } : {} } },
    )

  it.live("only bypasses permission for the explicitly mentioned agent by default", () => checkMentions(false))
  it.live("rejects unmentioned agents when autonomous delegation is disabled", () => checkMentions(true))

  it.live("execute creates a fresh actor under the parent session and reports its id", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        yield* installMockSpawn()
        const { chat, assistant } = yield* seed()
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "run",
              description: "inspect bug",
              prompt: "look into the cache key path",
              subagent_type: "general",
            },
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: {},
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        expect(result.metadata.sessionId).toBe(chat.id)
        expect(result.metadata.actorId).toBeDefined()
        expect(result.output).toContain(`actor_id: ${result.metadata.actorId}`)
        // The id is offered for follow-up via send/wait, never for a resume arg.
        expect(result.output).toContain("send")
      }),
    ),
  )

  it.live("execute shapes child permissions for task, todowrite, and primary tools", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          yield* installMockSpawn()
          const { chat, assistant } = yield* seed()
          const tool = yield* ActorTool
          const def = yield* tool.init()

          const result = yield* def.execute(
            {
              operation: {
                action: "run",
                description: "inspect bug",
                prompt: "look into the cache key path",
                subagent_type: "reviewer",
              },
            },
            {
              sessionID: chat.id,
              messageID: assistant.id,
              agent: "build",
              abort: new AbortController().signal,
              extra: {},
              messages: [],
              metadata: () => Effect.void,
              ask: () => Effect.void,
            },
          )

          // v9: run registers actor in registry with tools whitelist
          const actorReg = yield* ActorRegistry.Service
          const actor = yield* actorReg.get(chat.id, result.metadata.actorId)
          expect(actor).toBeDefined()
          expect(actor!.agent).toBe("reviewer")
          expect(result.metadata.sessionId).toBe(chat.id)
        }),
      {
        config: {
          agent: {
            reviewer: {
              mode: "subagent",
              permission: {
                actor: "allow",
              },
            },
          },
          experimental: {
            primary_tools: ["bash", "read"],
          },
        },
      },
    ),
  )
})

describe("Actor run result contract", () => {
  for (const structured of [false, true]) {
    for (const status of ["success", "failure"] as const) {
      it.live(`run preserves ${structured ? "structured" : "text"} ${status} after adding interruptible waiting`, () =>
        provideTmpdirInstance(() => Effect.gen(function* () {
          const payload = { answer: "CHILD-STRUCTURED" }
          const outcome: AgentOutcome = status === "success"
            ? { status, finalText: "CHILD-TEXT", ...(structured ? { structured: payload } : {}),
                reportedStatus: "partial", reportedSummary: "More work remains", warnings: ["CHILD-WARNING"] }
            : { status, error: "CHILD-FAILURE", finalText: "CHILD-TEXT", ...(structured ? { structured: payload } : {}) }
          let input: SpawnInput | undefined
          yield* installMockSpawn((value) => { input = value }, outcome)
          const { chat, assistant } = yield* seed()
          const tool = yield* ActorTool
          const def = yield* tool.init()
          const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] }
          const exit = yield* def.execute({ operation: {
            action: "run", description: "verify original result", prompt: "Return the child result.", subagent_type: "general",
            timeout_ms: 1000, ...(structured ? { output_schema: schema } : {}),
          } }, {
            sessionID: chat.id, messageID: assistant.id, agent: "build", abort: new AbortController().signal,
            extra: {}, messages: [], metadata: () => Effect.void, ask: () => Effect.void,
          }).pipe(Effect.exit)
          expect(input?.format).toEqual(structured ? { type: "json_schema", schema, retryCount: 2 } : undefined)
          if (status === "failure") {
            expect(exit._tag).toBe("Failure")
            if (exit._tag !== "Failure") throw new Error("failed run returned a successful tool result")
            expect(String(exit.cause)).toContain("Tool execution failed: CHILD-FAILURE")
            expect(String(exit.cause)).toContain(`Partial result: ${structured ? JSON.stringify(payload) : "CHILD-TEXT"}`)
            return
          }
          expect(exit._tag).toBe("Success")
          if (exit._tag !== "Success") throw new Error("successful run failed")
          expect(exit.value.metadata.actorId).toBe("general-1")
          expect(exit.value.metadata.sessionId).toBe(chat.id)
          expect(exit.value.output).toBe([
            "actor_id: general-1 (to give this subagent more work, `send` it another message)", "",
            '<actor_result status="partial" summary="More work remains">',
            structured ? JSON.stringify(payload) : "CHILD-TEXT", "</actor_result>", "Warning: CHILD-WARNING",
          ].join("\n"))
        })),
      )
    }
  }

  it.live("run schema accepts a positive integer timeout without extending spawn", () =>
    provideTmpdirInstance(() => Effect.gen(function* () {
      const tool = yield* ActorTool
      const def = yield* tool.init()
      const parse = (action: "run" | "spawn", timeout_ms: number) => def.parameters.safeParse({ operation: {
        action, description: "test deadline", prompt: "test", subagent_type: "general", timeout_ms,
      } })
      const valid = parse("run", 1000)
      expect(valid.success).toBe(true)
      if (valid.success) expect(valid.data.operation).toHaveProperty("timeout_ms", 1000)
      for (const value of [0, -1, 1.5]) expect(parse("run", value).success).toBe(false)
      expect(parse("spawn", 1000).success).toBe(false)
    })),
  )
})

describe("Actor tool subagent_type enum (F36)", () => {
  // The actor tool's `subagent_type` schema is built dynamically from the
  // agent registry, filtered to mode==="subagent" && !hidden. Spawnable
  // agents (general, explore, user-config-defined) appear in the enum;
  // hidden internals (title, summary, checkpoint-writer per F24) do not.
  // We probe via the resolved tool's parameters schema since that's the
  // contract surface the LLM hits — Actor.Service.spawn bypasses zod.
  it.live("subagent_type enum includes spawnable agents and rejects hidden ones", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const tool = yield* ActorTool
        const def = yield* tool.init()

        // Probe the subagent_type field directly. Validate the rest of the
        // payload has known-good shape so the only failing field is the enum.
        const accept = (subagentType: string) =>
          def.parameters.safeParse({
            operation: {
              action: "spawn",
              description: "test",
              prompt: "test",
              subagent_type: subagentType,
            },
          })

        // general and explore are mode="subagent" + !hidden → in the enum.
        expect(accept("general").success).toBe(true)
        expect(accept("explore").success).toBe(true)

        // title, summary, checkpoint-writer are hidden=true → not in the enum.
        expect(accept("title").success).toBe(false)
        expect(accept("summary").success).toBe(false)
        expect(accept("checkpoint-writer").success).toBe(false)

        // Made-up name → not in the enum.
        expect(accept("does-not-exist").success).toBe(false)
      }),
    ),
  )

  it.live("user-config-defined subagents appear in the enum", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const tool = yield* ActorTool
          const def = yield* tool.init()

          const accept = (subagentType: string) =>
            def.parameters.safeParse({
              operation: {
                action: "spawn",
                description: "test",
                prompt: "test",
                subagent_type: subagentType,
              },
            })

          // User-config-defined "alpha" is mode="subagent" → in the enum.
          expect(accept("alpha").success).toBe(true)
        }),
      {
        config: {
          agent: {
            alpha: {
              description: "Alpha agent",
              mode: "subagent",
            },
          },
        },
      },
    ),
  )

  // Mirror of the task tool's schema regression test (commit 334cf6708).
  // The pre-discriminated-union schema let the model fill every "optional" string
  // with "", which slipped past the runtime guards in some paths and produced
  // confusing tool errors elsewhere.
  it.live("schema rejects empty strings, unknown fields, and per-action missing required fields", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const tool = yield* ActorTool
        const def = yield* tool.init()
        const params = def.parameters
        const wrap = (op: Record<string, unknown>) => params.safeParse(op)

        // run (sync) and spawn (async): operation envelope required; action/description/prompt/subagent_type required.
        expect(wrap({ operation: { action: "run", description: "x", prompt: "y", subagent_type: "general" } }).success).toBe(true)
        expect(wrap({ operation: { action: "spawn", description: "x", prompt: "y", subagent_type: "general" } }).success).toBe(true)

        expect(wrap({ operation: { action: "run", description: "", prompt: "y", subagent_type: "general" } }).success).toBe(false)
        expect(wrap({ operation: { action: "run", description: "x", prompt: "", subagent_type: "general" } }).success).toBe(false)
        expect(wrap({ operation: { action: "run", description: "x", prompt: "y", subagent_type: "general", junk: "z" } }).success).toBe(false)
        // spawn/run never resume — actor_id is not part of their schema, so a model
        // reaching for it gets a validation error instead of a silently fresh actor.
        expect(wrap({ operation: { action: "run", description: "x", prompt: "y", subagent_type: "general", actor_id: "general-1" } }).success).toBe(false)
        expect(wrap({ operation: { action: "spawn", description: "x", prompt: "y", subagent_type: "general", actor_id: "general-1" } }).success).toBe(false)
        // Model-facing spawn/run cannot request fork/context inheritance (system-only).
        expect(wrap({ operation: { action: "run", description: "x", prompt: "y", subagent_type: "general", context: "full" } }).success).toBe(false)
        expect(wrap({ operation: { action: "spawn", description: "x", prompt: "y", subagent_type: "general", context: "state" } }).success).toBe(false)
        expect(wrap({ operation: { action: "run", description: "x", prompt: "y", subagent_type: "general", context: "none" } }).success).toBe(false)
        expect(wrap({ operation: { action: "run", description: "x", prompt: "y" } }).success).toBe(false) // missing subagent_type
        expect(wrap({ operation: { action: "run", prompt: "y", subagent_type: "general" } }).success).toBe(false) // missing description
        expect(wrap({ description: "x", prompt: "y", subagent_type: "general" }).success).toBe(false) // missing operation envelope

        // status / wait / cancel: actor_id required and non-empty.
        expect(wrap({ operation: { action: "status", actor_id: "abc" } }).success).toBe(true)
        expect(wrap({ operation: { action: "status" } }).success).toBe(false)
        expect(wrap({ operation: { action: "status", actor_id: "" } }).success).toBe(false)
        expect(wrap({ operation: { action: "wait" } }).success).toBe(false)
        expect(wrap({ operation: { action: "cancel" } }).success).toBe(false)
        // kill is no longer a valid action
        expect(wrap({ operation: { action: "kill", actor_id: "abc" } }).success).toBe(false)

        // Flat shape (old format) is rejected — the discriminator must live inside the envelope.
        expect(
          params.safeParse({ operation: "run", description: "x", prompt: "y", subagent_type: "general" }).success,
        ).toBe(false)
      }),
    ),
  )

  it.live("flattened schema keeps operation as the sole root key (mimo can't drop the discriminator)", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const tool = yield* ActorTool
        const def = yield* tool.init()
        const fakeModel = {
          providerID: "mimo",
          api: { id: "mimo-v2.5-pro", npm: "@ai-sdk/openai-compatible" },
          id: "mimo-v2.5-pro",
          capabilities: { input: {} },
        } as any
        const flat = transformSchema(fakeModel, z.toJSONSchema(def.parameters)) as any
        // Root must expose ONLY `operation`. A flat bag (the bug) lets mimo omit
        // the discriminator entirely; a nested envelope makes it unmissable.
        expect(Object.keys(flat.properties)).toEqual(["operation"])
        expect(flat.required).toEqual(["operation"])
        // The operation node must carry type:"object" (the .meta fix) so models
        // don't stringify the envelope, and must retain its inner 7-way union.
        expect(flat.properties.operation.type).toBe("object")
        expect((flat.properties.operation.oneOf ?? flat.properties.operation.anyOf).length).toBe(7)
      }),
    ),
  )

  // The union order is behaviour-neutral for PARSING but it is the one part of
  // "spawn is the default" that reaches the model as structure rather than
  // prose: the branch order in the JSON schema handed to the provider. The
  // actor.txt wording tests assert a file on disk; this asserts the wire format.
  it.live("flattened schema offers spawn ahead of run in the operation union", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const tool = yield* ActorTool
        const def = yield* tool.init()
        const fakeModel = {
          providerID: "mimo",
          api: { id: "mimo-v2.5", npm: "@ai-sdk/openai-compatible" },
          id: "mimo-v2.5",
          capabilities: { input: {} },
        } as any
        const flat = transformSchema(fakeModel, z.toJSONSchema(def.parameters)) as any
        const branches = (flat.properties.operation.oneOf ?? flat.properties.operation.anyOf) as any[]
        const actions = branches.map((b) => b.properties?.action?.const ?? b.properties?.action?.enum?.[0])
        expect(actions).toContain("spawn")
        expect(actions).toContain("run")
        expect(actions[0]).toBe("spawn")
        expect(actions.indexOf("spawn")).toBeLessThan(actions.indexOf("run"))
      }),
    ),
  )

  it.live("schema accepts an arbitrary task_id string (validation moved to execute)", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const tool = yield* ActorTool
        const def = yield* tool.init()
        const probe = (task_id: string) =>
          def.parameters.safeParse({
            operation: {
              action: "run",
              description: "test",
              prompt: "test",
              subagent_type: "general",
              task_id,
            },
          })

        // Well-formed TID: accepted (as before).
        expect(probe("T4").success).toBe(true)
        // Malformed TID: previously rejected by the regex and hard-failed the
        // whole call; now accepted at the schema layer so execute can degrade it.
        expect(probe("not-a-task").success).toBe(true)
        expect(probe("banana").success).toBe(true)
      }),
    ),
  )
})

describe("Actor tool task_id degradation", () => {
  it.live("malformed task_id degrades to ad-hoc with a notice", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        yield* installMockSpawn()
        const { chat, assistant } = yield* seed()
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "run",
              description: "inspect bug",
              prompt: "look into it",
              subagent_type: "general",
              task_id: "not-a-task",
            },
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: {},
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        expect(result.output).toContain("task_id")
        expect(result.output).toContain("not-a-task")
        expect(result.output.toLowerCase()).toContain("ad-hoc")
      }),
    ),
  )

  it.live("well-formed but nonexistent task_id degrades to ad-hoc with a notice", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        yield* installMockSpawn()
        const { chat, assistant } = yield* seed()
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "run",
              description: "inspect bug",
              prompt: "look into it",
              subagent_type: "general",
              task_id: "T999",
            },
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: {},
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        expect(result.output).toContain("T999")
        expect(result.output.toLowerCase()).toContain("ad-hoc")
      }),
    ),
  )

  it.live("existing task_id is preserved with no degradation notice", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        let capturedTaskId: string | undefined = "UNSET"
        yield* installMockSpawn((input) => {
          capturedTaskId = input.task_id
        })
        const { chat, assistant } = yield* seed()
        const tasks = yield* TaskRegistry.Service
        const task = yield* tasks.create({ session_id: chat.id, summary: "real task" })

        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "run",
              description: "inspect bug",
              prompt: "look into it",
              subagent_type: "general",
              task_id: task.id,
            },
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: {},
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        // No degradation notice when the task genuinely exists.
        expect(result.output.toLowerCase()).not.toContain("ran ad-hoc")
        // And the valid id is actually threaded through to spawn.
        expect(capturedTaskId).toBe(task.id)
      }),
    ),
  )

  it.live("background spawn with malformed task_id includes the notice in its output", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        yield* installMockSpawn()
        const { chat, assistant } = yield* seed()
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "spawn",
              description: "bg task",
              prompt: "do it in the background",
              subagent_type: "general",
              task_id: "not-a-task",
            },
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: {},
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        expect(result.output).toContain("not-a-task")
        expect(result.output.toLowerCase()).toContain("ad-hoc")
        expect(result.output).toContain("Background sub-session started")
      }),
    ),
  )
})

// docs/compose/spec/reasoning-variants.md S2.3 — subagents inherit the parent turn's variant.
describe("Actor tool reasoning variant inheritance", () => {
  const xiaomi = {
    enabled_providers: ["test", "xiaomi"],
    // The fixture catalog declares no effort levels for mimo-v2-pro; config offers "high".
    provider: { xiaomi: { options: { apiKey: "test-key" }, models: { "mimo-v2-pro": { variants: { high: {} } } } } },
  }

  const spawnWith = (operation: Record<string, unknown>, parentVariant?: string) =>
    Effect.gen(function* () {
      let captured: SpawnInput | undefined
      yield* installMockSpawn((input) => {
        captured = input
      })
      const { chat, assistant } = yield* seed()
      if (parentVariant) yield* (yield* Session.Service).updateMessage({ ...assistant, variant: parentVariant })
      const def = yield* (yield* ActorTool).init()
      yield* def.execute(
        { operation: { action: "run", description: "probe", prompt: "probe", subagent_type: "general", ...operation } },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {},
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )
      return captured
    })

  it.live("same model inherits the parent variant", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const input = yield* spawnWith({}, "high")
        expect(input?.model).toEqual(ref)
        expect(input?.variant).toBe("high")
      }),
    ),
  )

  it.live("no parent variant passes none", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        expect((yield* spawnWith({}))?.variant).toBeUndefined()
      }),
    ),
  )

  it.live("a different model inherits only when it offers the same level", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          expect((yield* spawnWith({ model: "xiaomi/mimo-v2-pro" }, "high"))?.variant).toBe("high")
          expect((yield* spawnWith({ model: "xiaomi/mimo-v2-pro" }, "max"))?.variant).toBeUndefined()
          // toggle-only model: no levels at all
          expect((yield* spawnWith({ model: "xiaomi/mimo-v2-flash" }, "high"))?.variant).toBeUndefined()
        }),
      { config: xiaomi },
    ),
  )

  it.live("an agent's own variant on its configured model is not overridden", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const input = yield* spawnWith({ subagent_type: "tuned" }, "high")
          expect(input?.variant).toBeUndefined()
        }),
      {
        config: {
          ...xiaomi,
          agent: { tuned: { description: "Tuned", mode: "subagent", model: "xiaomi/mimo-v2-pro", variant: "low" } },
        },
      },
    ),
  )
})
