import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { ToolRegistry } from "../../src/tool"
import { Agent } from "../../src/agent/agent"
import { hasActorTool } from "../../src/agent/config"
import { ProviderID, ModelID } from "../../src/provider/schema"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { testEffect } from "../lib/effect"
import { provideTmpdirInstance } from "../fixture/fixture"
import { Instance } from "../../src/project/instance"

const it = testEffect(
  Layer.mergeAll(ToolRegistry.defaultLayer, Agent.defaultLayer, CrossSpawnSpawner.defaultLayer),
)

afterEach(async () => {
  await Instance.disposeAll()
})

const ids = (agent: Agent.Info) =>
  Effect.gen(function* () {
    const tools = yield* (yield* ToolRegistry.Service).tools({
      providerID: ProviderID.opencode,
      modelID: ModelID.make("opencode/claude-sonnet-4-6"),
      agent,
    })
    return tools.map((t) => t.id)
  })

const get = (name: string) =>
  Effect.gen(function* () {
    const agent = yield* (yield* Agent.Service).get(name)
    if (!agent) throw new Error(`no ${name} agent`)
    return agent
  })

// `actor` is the only tool that spawns child agents, so no `mode: "subagent"`
// agent may see it — otherwise a subagent recursively delegates its own work.
// The gate is on mode, not name, so a user-config subagent (which defaults to
// `"*": "allow"`) cannot opt itself back in.
describe("ToolRegistry.tools: actor tool subagent gating", () => {
  it.live("primaries still see the actor tool", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        expect(yield* ids(yield* get("build"))).toContain("actor")
      }),
      { config: { experimental: { enable_actor_tool: true } } },
    ),
  )

  it.live("native subagents do not see the actor tool", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        expect(yield* ids(yield* get("general"))).not.toContain("actor")
        expect(yield* ids(yield* get("explore"))).not.toContain("actor")
      }),
      { config: { experimental: { enable_actor_tool: true } } },
    ),
  )

  it.live("user-config subagents do not see the actor tool", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const helper = yield* get("helper")
          expect(helper.mode).toBe("subagent")
          expect(helper.toolAllowlist).toBeUndefined()
          const tools = yield* ids(helper)
          expect(tools).not.toContain("actor")
          // still full-capability otherwise — the gate removes only `actor`
          expect(tools).toContain("edit")
          expect(tools).toContain("bash")
        }),
      { config: { experimental: { enable_actor_tool: true }, agent: { helper: { description: "Helper", mode: "subagent" } } } },
    ),
  )

  // checkpoint-writer is a fork agent: its LLM-visible tool schema must stay
  // byte-identical to the primary parent's captured ForkContext.tools or the
  // prefix cache breaks. Its real authority is the actor.tools whitelist in
  // tryStartCheckpointWriter, which already omits `actor`.
  it.live("checkpoint-writer keeps actor in its schema (fork prefix-cache parity)", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const writer = yield* get("checkpoint-writer")
        expect(writer.mode).toBe("subagent")
        expect(yield* ids(writer)).toEqual(yield* ids(yield* get("build")))
      }),
      { config: { experimental: { enable_actor_tool: true } } },
    ),
  )

  // hasActorTool is the predicate ToolRegistry.available masks with, so it must
  // agree with the resulting schema for every registered agent.
  it.live("hasActorTool agrees with the mask for every agent", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const agents = yield* (yield* Agent.Service).list()
          for (const agent of agents) {
            expect({ agent: agent.name, actor: (yield* ids(agent)).includes("actor") }).toEqual({
              agent: agent.name,
              actor: hasActorTool(agent),
            })
          }
        }),
      { config: { experimental: { enable_actor_tool: true }, agent: { helper: { description: "Helper", mode: "subagent" } } } },
    ),
  )
})

describe("hasActorTool", () => {
  test("primaries and system-spawned agents keep it, other subagents don't", () => {
    expect(hasActorTool({ name: "build", mode: "primary" })).toBe(true)
    expect(hasActorTool({ name: "helper", mode: "all" })).toBe(true)
    expect(hasActorTool({ name: "checkpoint-writer", mode: "subagent" })).toBe(true)
    expect(hasActorTool({ name: "general", mode: "subagent" })).toBe(false)
    expect(hasActorTool({ name: "explore", mode: "subagent" })).toBe(false)
  })

  // dream/distill are system-spawned, so the mode gate exempts them, but their
  // toolAllowlist omits `actor`.
  test("an allowlist without actor wins over the system-spawned exemption", () => {
    expect(hasActorTool({ name: "distill", mode: "subagent", toolAllowlist: ["read", "memory"] })).toBe(false)
    expect(hasActorTool({ name: "build", mode: "primary", toolAllowlist: ["read"] })).toBe(false)
  })

  test("an unresolvable agent keeps the tool", () => {
    expect(hasActorTool(undefined)).toBe(true)
  })
})
