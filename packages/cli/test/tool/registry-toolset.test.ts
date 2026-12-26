import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { z } from "zod"
import { Shell } from "../../src/shell/shell"
import { Flag } from "../../src/flag/flag"
import { toolScriptRegistry } from "../../src/tool/tool-script-ref"
import { ToolRegistry } from "../../src/tool"
import { Agent } from "../../src/agent/agent"
import { ProviderID, ModelID } from "../../src/provider/schema"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { testEffect } from "../lib/effect"
import type { Config } from "../../src/config"
import { provideTmpdirInstance } from "../fixture/fixture"

const it = testEffect(
  Layer.mergeAll(ToolRegistry.defaultLayer, Agent.defaultLayer, CrossSpawnSpawner.defaultLayer),
)

describe("ToolRegistry.tools: toolset selection", () => {
  for (const [name, experimental, expected] of [
    ["default", {}, ["actor"]],
    ["actor disabled", { enable_actor_tool: false }, []],
    ["task only", { enable_task_tool: true, enable_actor_tool: false }, ["task"]],
    ["actor only", { enable_actor_tool: true }, ["actor"]],
    ["both", { enable_task_tool: true, enable_actor_tool: true }, ["actor", "task"]],
  ] as const) {
    it.live(`gates direct and exec tools independently: ${name}`, () =>
      provideTmpdirInstance(
        () => Effect.gen(function* () {
          const reg = yield* ToolRegistry.Service
          const agent = yield* (yield* Agent.Service).get("build")
          const input = { providerID: ProviderID.make("test"), modelID: ModelID.make("model"), agent }
          const select = (tools: { id: string }[]) =>
            tools.map((tool) => tool.id).filter((id) => id === "task" || id === "actor").sort()
          expect(select(yield* reg.tools({ ...input, harness: "default" }))).toEqual([...expected])
          const codex = { ...input, harness: "codex" as const }
          expect(select(yield* reg.registered(codex))).toEqual([...expected])
          const exec = (yield* reg.tools(codex)).find((tool) => tool.id === "exec")
          for (const id of ["task", "actor"]) {
            expect(exec?.description.includes(`tools.${id}(...)`)).toBe(expected.some((item) => item === id))
          }
          const dispatch = toolScriptRegistry.current
          if (!dispatch) throw new Error("missing exec registry")
          expect(select(yield* dispatch(codex))).toEqual([...expected])
          expect(select(yield* dispatch())).toEqual([...expected])
          expect((yield* reg.named()).actor.id).toBe("actor")
          expect(select(yield* dispatch({ ...codex, mentionedAgents: ["general"] }))).toContain("actor")
          expect(select(yield* dispatch(codex))).toEqual([...expected])
        }),
        { config: { experimental } },
      ),
    )
  }

  it.live("advertises only exec in Codex mode while keeping hidden tools registered", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const build = yield* agents.get("build")
        const tools = yield* reg.tools({
          providerID: ProviderID.opencode,
          modelID: ModelID.make("openai/gpt-5.4"),
          agent: build,
          harness: "codex",
        })
        const registered = yield* reg.registered({
          providerID: ProviderID.opencode,
          modelID: ModelID.make("openai/gpt-5.4"),
          agent: build,
          harness: "codex",
        })
        const ids = tools.map((tool) => tool.id)
        const nested = [
          "bash",
          "apply_patch",
          "view_image",
          "question",
          "webfetch",
          "skill",
        ]

        expect(ids).toEqual(["exec"])
        expect(registered.map((tool) => tool.id)).toContain("webfetch")
        nested.forEach((id) => expect(ids).not.toContain(id))

        const description = tools.find((tool) => tool.id === "exec")?.description ?? ""
        expect(description.includes("skill_search(input:")).toBe(Flag.MIMOCODE_ENABLE_SKILL_SEARCH)
        expect(description.includes("memory(input:")).toBe(Flag.MIMOCODE_ENABLE_MEMORY_TOOL)
        expect(description.includes("history(input:")).toBe(Flag.MIMOCODE_ENABLE_HISTORY_TOOL)
        expect(description.includes("cron(input:")).toBe(Flag.MIMOCODE_EXPERIMENTAL_CRON)
        expect(description).toContain("tools.actor(...)")
        expect(description).not.toContain("task(input:")
        expect(description).toContain("webfetch(input:")
        nested.filter((id) => id !== "bash").forEach((id) => expect(description).toContain(`${id}(input:`))
        expect(description).toContain("exec_command(input:")
        expect(description).not.toContain("\n  bash(input:")
        expect(description).toContain("`timeout` is always measured in milliseconds")
      }),
    ),
  )

  it.live("uses the harness rather than the model to select the toolset", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const build = yield* agents.get("build")
        const normalDefault = yield* reg.tools({
          providerID: ProviderID.make("xiaomi"),
          modelID: ModelID.make("mimo-v2.6"),
          agent: build,
        })
        const responsesDefault = yield* reg.tools({
          providerID: ProviderID.make("xiaomi"),
          modelID: ModelID.make("mimo-v2.6-ptc"),
          agent: build,
        })
        const normalCodex = yield* reg.tools({
          providerID: ProviderID.make("xiaomi"),
          modelID: ModelID.make("mimo-v2.6"),
          agent: build,
          harness: "codex",
        })
        const responsesCodex = yield* reg.tools({
          providerID: ProviderID.make("xiaomi"),
          modelID: ModelID.make("mimo-v2.6-ptc"),
          agent: build,
          harness: "codex",
        })

        expect(normalDefault.some((tool) => tool.id === "cron")).toBe(Flag.MIMOCODE_EXPERIMENTAL_CRON)
        expect(normalDefault.map((tool) => tool.id)).toContain("bash")
        expect(normalDefault.map((tool) => tool.id)).not.toContain("exec")
        expect(responsesDefault.map((tool) => tool.id)).toContain("bash")
        expect(responsesDefault.map((tool) => tool.id)).not.toContain("exec")
        expect(normalCodex.map((tool) => tool.id)).toEqual(["exec"])
        const gptDefault = yield* reg.tools({
          providerID: ProviderID.openai,
          modelID: ModelID.make("gpt-5.4"),
          agent: build,
        })
        for (const tools of [normalDefault, responsesDefault, gptDefault]) {
          const bash = tools.find((tool) => tool.id === "bash")!
          const timeout = Flag.MIMOCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS || 120_000
          expect(bash.description).toBe(`Execute a command in a fresh ${Shell.name(Shell.acceptable())} shell on ${process.platform} (${process.arch}). Default timeout: ${timeout} ms.`)
          const schema = z.toJSONSchema(bash.parameters)
          expect(Object.keys(schema.properties ?? {})).toEqual(["command", "timeout", "max_output_tokens"])
          expect(schema.required).toEqual(["command"])
          expect(JSON.stringify(schema)).not.toContain('"description"')
        }
        for (const tools of [normalCodex, responsesCodex]) {
          expect(tools[0].description).not.toContain("workdir")
          expect(tools[0].description).toContain("exec_command(input: { cmd: string")
        }
        expect(gptDefault.map((tool) => tool.id)).toContain("bash")
        expect(gptDefault.map((tool) => tool.id)).not.toContain("exec")
        expect(responsesCodex.map((tool) => tool.id)).toEqual(["exec"])
      }),
    ),
  )

  it.live("respects optional tool flags outside Codex mode", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const general = yield* agents.get("general")
        if (!general) throw new Error("no general agent")
        const tools = yield* reg.tools({
          providerID: ProviderID.opencode,
          modelID: ModelID.make("opencode/claude-sonnet-4-6"),
          agent: general,
        })
        expect(tools.some((tool) => tool.id === "skill_search")).toBe(Flag.MIMOCODE_ENABLE_SKILL_SEARCH)
        expect(tools.some((tool) => tool.id === "skill")).toBeTrue()
        const ids = yield* reg.ids()
        for (const [id, enabled] of Object.entries({
          grep: Flag.MIMOCODE_ENABLE_GLOB_GREP,
          glob: Flag.MIMOCODE_ENABLE_GLOB_GREP,
          memory: Flag.MIMOCODE_ENABLE_MEMORY_TOOL,
          history: Flag.MIMOCODE_ENABLE_HISTORY_TOOL,
        })) {
          expect(ids.includes(id)).toBe(enabled)
          expect(tools.some((tool) => tool.id === id)).toBe(enabled)
        }
      }),
    ),
  )

  it.live("masks dedicated file tools in Codex mode", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const general = yield* agents.get("general")
        if (!general) throw new Error("no general agent")
        const tools = yield* reg.registered({
          providerID: ProviderID.opencode,
          modelID: ModelID.make("opencode/claude-sonnet-4-6"),
          agent: general,
          harness: "codex",
        })
        for (const id of ["read", "write", "edit", "multiedit", "grep", "glob"])
          expect(tools.some((tool) => tool.id === id)).toBeFalse()
      }),
    ),
  )

  it.live("task parameters expose the JSON operation schema (no script field)", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const general = yield* agents.get("general")
        if (!general) throw new Error("no general agent")
        const tools = yield* reg.tools({
          providerID: ProviderID.opencode,
          modelID: ModelID.make("opencode/claude-sonnet-4-6"),
          agent: general,
        })
        const task = tools.find((t) => t.id === "task")
        expect(task).toBeDefined()
        // JSON mode → parameters is an object wrapping an `operation` discriminated
        // union (discriminator "action"). Confirm `operation` is present and `script`
        // (the shell-mode shape) is not.
        const schema = task!.parameters as any
        expect(schema.shape?.operation ?? schema._def?.shape?.operation).toBeDefined()
        expect(schema.shape?.script ?? schema._def?.shape?.script).toBeUndefined()
      }),
      { config: { experimental: { enable_task_tool: true } } },
    ),
  )

  it.live("offers Exa search tools to no provider unless explicitly enabled", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const reg = yield* ToolRegistry.Service
        const agents = yield* Agent.Service
        const build = yield* agents.get("build")
        const ids = (providerID: string) =>
          reg
            .tools({ providerID: ProviderID.make(providerID), modelID: ModelID.make("mimo-v2.6"), agent: build })
            .pipe(Effect.map((tools) => tools.map((tool) => tool.id)))
        for (const providerID of ["xiaomi", "xiaomi-token-plan-cn", "openai", "opencode"]) {
          const tools = yield* ids(providerID)
          expect(tools).not.toContain("websearch")
          expect(tools).not.toContain("codesearch")
        }
      }),
    ),
  )
  it.live("offers each media tool only when the model and its adapter accept the kind", () => {
    const model = (input: Array<"text" | "image" | "audio" | "video">) => ({
      name: input.join("+"),
      tool_call: true,
      limit: { context: 8000, output: 1000 },
      modalities: { input, output: ["text" as const] },
    })
    const provider = (npm: string, models: Record<string, ReturnType<typeof model>>) => ({
      name: npm,
      npm,
      env: [],
      options: { apiKey: "test-key", baseURL: "https://example.com/v1" },
      models,
    })
    const config = {
      enabled_providers: ["media-compat", "media-anthropic", "media-undeclared"],
      provider: {
        "media-compat": provider("@ai-sdk/openai-compatible", {
          text: model(["text"]),
          image: model(["text", "image"]),
          av: model(["text", "audio", "video"]),
        }),
        "media-anthropic": provider("@ai-sdk/anthropic", { av: model(["text", "audio", "video"]) }),
        "media-undeclared": provider("@ai-sdk/openai", { av: model(["text", "audio", "video"]) }),
      },
    } satisfies Partial<Config.Info>

    return provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const reg = yield* ToolRegistry.Service
          const agents = yield* Agent.Service
          const build = yield* agents.get("build")
          const media = (providerID: string, modelID: string, harness?: "codex") =>
            reg
              .registered({
                providerID: ProviderID.make(providerID),
                modelID: ModelID.make(modelID),
                agent: build,
                harness,
              })
              .pipe(Effect.map((tools) => tools.map((tool) => tool.id)))
          const only = (ids: string[]) => ids.filter((id) => id.startsWith("read_") || id === "view_image")

          expect(only(yield* media("media-compat", "text"))).toEqual([])
          expect(only(yield* media("media-compat", "image"))).toEqual(["read_image"])
          expect(only(yield* media("media-compat", "av"))).toEqual(["read_audio", "read_video"])
          expect(only(yield* media("media-anthropic", "av"))).toEqual([])
          expect(only(yield* media("media-undeclared", "av"))).toEqual([])
          expect(only(yield* media("media-missing", "nope"))).toEqual([])
          expect(only(yield* media("media-compat", "image", "codex"))).toEqual(["view_image"])

          const tools = yield* reg.tools({
            providerID: ProviderID.make("media-compat"),
            modelID: ModelID.make("av"),
            agent: build,
          })
          const read = tools.find((tool) => tool.id === "read")?.description ?? ""
          expect(read).not.toContain("You can read and understand")
          expect(read).not.toContain("read_audio")
        }),
      { config },
    )
  })

})
