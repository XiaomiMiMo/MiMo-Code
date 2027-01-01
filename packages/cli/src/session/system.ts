import { Context, Effect, Layer } from "effect"

import { Instance } from "../project/instance"

import PROMPT_DEFAULT from "./prompt/default.txt"
import PROMPT_GPT from "./prompt/gpt.txt"
import type { Provider } from "@/provider"
import type { Agent } from "@/agent/agent"
import { Permission } from "@/permission"
import { Skill } from "@/skill"
import { Flag } from "@/flag/flag"
import { type HarnessMode, usesCodexMode } from "@/tool/gpt"

// Every model sees the same default system prompt; only the opt-in Codex
// mode swaps in its own prompt to match the exec toolset.
export function provider(_model: Provider.Model, harness?: HarnessMode) {
  return [usesCodexMode(harness) ? PROMPT_GPT : PROMPT_DEFAULT]
}

export function agent(agent: Agent.Info, model: Provider.Model, harness?: HarnessMode) {
  return agent.prompt ? [agent.prompt] : provider(model, harness)
}

export interface Interface {
  readonly environment: (model: Provider.Model) => Effect.Effect<string[]>
  /** Model-visible skills for the catalog reminder; empty when the skill tool is disabled. */
  readonly skillCatalog: (agent: Agent.Info) => Effect.Effect<Skill.Info[]>
  /** Rescan skill roots for the current directory. */
  readonly refreshSkills: () => Effect.Effect<void>
  readonly available: (agent?: Agent.Info) => Effect.Effect<Skill.Info[]>
  readonly all: () => Effect.Effect<Skill.Info[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SystemPrompt") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const skill = yield* Skill.Service

    return Service.of({
      environment: Effect.fn("SystemPrompt.environment")(function* (model: Provider.Model) {
        if (!Flag.MIMOCODE_ENABLE_DYNAMIC_SYSTEM_PROMPT) return []
        const project = Instance.project
        return [
          [
            `You are MiMo Code Agent, built by Xiaomi MiMo Team. You are an interactive agent that helps users with software engineering tasks.`,
            `You are powered by the model named ${model.api.id}. The exact model ID is ${model.providerID}/${model.api.id}`,
            `Here is some useful information about the environment you are running in:`,
            `<env>`,
            `  Working directory: ${Instance.directory}`,
            `  Workspace root folder: ${Instance.worktree}`,
            `  Is directory a git repo: ${project.vcs === "git" ? "yes" : "no"}`,
            `  Platform: ${process.platform}`,
            `</env>`,
          ].join("\n"),
          `IMPORTANT: Your response must ALWAYS strictly follow the same major language as the user.`,
        ]
      }),

      skillCatalog: Effect.fn("SystemPrompt.skillCatalog")(function* (agent: Agent.Info) {
        if (Permission.disabled(["skill"], agent.permission).has("skill")) return []
        return yield* skill.modelInvocable(agent)
      }),

      refreshSkills: Effect.fn("SystemPrompt.refreshSkills")(function* () {
        yield* skill.refresh()
      }),

      // The user surface: authorization-filtered but NOT model-reachability
      // filtered, because it backs the mention scan that loads a skill the user
      // invoked explicitly. Do not switch this to modelInvocable.
      available: Effect.fn("SystemPrompt.available")(function* (agent?: Agent.Info) {
        return yield* skill.available(agent)
      }),

      all: Effect.fn("SystemPrompt.all")(function* () {
        return yield* skill.all()
      }),
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Skill.defaultLayer))

export * as SystemPrompt from "./system"
