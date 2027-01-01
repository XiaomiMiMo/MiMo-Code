import z from "zod"
import { Effect } from "effect"
import { Agent } from "../agent/agent"
import { Ripgrep } from "../file/ripgrep"
import { Skill } from "../skill"
import { BuiltinWorkflow } from "../workflow/builtin"
import * as Tool from "./tool"
import { renderSkillContent } from "./skill-content"
import DESCRIPTION from "./skill.txt"

const Parameters = z.object({
  skill: z.string(),
  args: z.string().optional(),
})

export const SkillTool = Tool.define(
  "skill",
  Effect.gen(function* () {
    const skill = yield* Skill.Service
    const rg = yield* Ripgrep.Service
    const agents = yield* Agent.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: z.infer<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          // A name the current snapshot lacks may be a skill created since this
          // turn's rescan; look once more before reporting it missing.
          const info =
            (yield* skill.get(params.skill)) ?? (yield* skill.refresh().pipe(Effect.andThen(skill.get(params.skill))))
          if (!info) {
            if (BuiltinWorkflow.get(params.skill)) {
              throw new Error(`"${params.skill}" is a built-in workflow, not a skill.`)
            }
            // Same set the tool description advertises, so a near miss cannot
            // reveal a skill the model is not allowed to see.
            const available = (yield* skill.modelInvocable(yield* agents.get(ctx.agent)))
              .map((item) => item.name)
              .join(", ")
            throw new Error(`Skill "${params.skill}" not found. Available skills: ${available || "none"}`)
          }

          if (info.disable_model_invocation) {
            throw new Error(`Skill "${info.name}" sets disable-model-invocation. Only the user can start /${info.name}.`)
          }

          yield* ctx.ask({
            permission: "skill",
            patterns: [params.skill],
            always: [params.skill],
            metadata: {},
          })

          const rendered = yield* renderSkillContent(info, rg, ctx.abort, params.args)

          return {
            title: `Loaded skill: ${info.name}`,
            output: rendered.output,
            metadata: {
              name: info.name,
              dir: rendered.dir,
            },
          }
        }).pipe(Effect.orDie),
    }
  }),
)
