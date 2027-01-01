import { afterAll, beforeAll, describe, expect } from "bun:test"
import { Effect } from "effect"
import { Flag } from "../../src/flag/flag"
import { Session } from "../../src/session"
import type { MessageV2 } from "../../src/session/message-v2"
import { SessionPrompt } from "../../src/session/prompt"
import { provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { withEnv } from "../lib/env"
import { makeLayer, providerCfg, ref } from "../workflow/lib"

const it = testEffect(makeLayer())

type WireTool = { function: { name: string; description: string; parameters: unknown } }

function declarations(description: string) {
  return [...description.matchAll(/^  (\w+)\(input: /gm)].map((match) => match[1])
}

const advice =
  /skill_search(?!\(input:)|\b(?:history|grep|glob|task)`? tool\b|tools\.\w+\(|prefer dedicated|vision-capability|actor models --vision|task_id/i

// Exercise the final provider payload, including script declarations embedded as prose.
for (let mask = 0; mask < 8; mask++) {
  const files = Boolean(mask & 1)
  const search = Boolean(mask & 2)
  const history = Boolean(mask & 4)
  describe(`glob/grep=${files}, skill search=${search}, history=${history}`, () => {
    withEnv({
      MIMOCODE_ENABLE_DYNAMIC_SYSTEM_PROMPT: "1",
      MIMOCODE_ENABLE_MEMORY: "1",
      MIMOCODE_ENABLE_MEMORY_TOOL: "1",
      MIMOCODE_ENABLE_SKILL_SEARCH: search ? "1" : "0",
      MIMOCODE_ENABLE_HISTORY_TOOL: history ? "1" : "0",
      MIMOCODE_CODEX_MODE: undefined,
    })
    const original = Flag.MIMOCODE_ENABLE_GLOB_GREP
    beforeAll(() => {
      Flag.MIMOCODE_ENABLE_GLOB_GREP = files
    })
    afterAll(() => {
      Flag.MIMOCODE_ENABLE_GLOB_GREP = original
    })

    it.live("optional tools and their schemas agree with the prompt in both harnesses", () =>
      provideTmpdirServer(
        Effect.fnUntraced(function* ({ llm }) {
          const prompt = yield* SessionPrompt.Service
          const sessions = yield* Session.Service
          for (const harness of ["default", "codex"] as const) {
            const session = yield* sessions.create({ title: "Tool contract" })
            yield* llm.text("done")
            yield* prompt.prompt({
              agent: "build",
              sessionID: session.id,
              model: ref,
              harness,
              parts: [{ type: "text", text: "Inspect the workspace" }],
            })
            const request = (yield* llm.inputs).at(-1)!
            const tools = (request.tools as WireTool[]).map((entry) => entry.function)
            const names = tools.map((tool) => tool.name)
            const exec = tools.find((tool) => tool.name === "exec")
            if (harness === "codex") expect(names).toEqual(["exec"])
            const exposed = harness === "codex" ? declarations(exec!.description) : names
            expect(exposed.includes("glob")).toBe(files && harness === "default")
            expect(exposed.includes("grep")).toBe(files && harness === "default")
            expect(exposed.includes("history")).toBe(history)
            expect(exposed.includes("skill_search")).toBe(search)
            expect(exposed).toContain("memory")
            expect(exposed).toContain("actor")
            expect(exposed).not.toContain("task")
            expect(exposed).not.toContain("multiedit")
            expect(exposed).not.toContain("view_image")
            expect(JSON.stringify(request.messages)).not.toMatch(advice)
            for (const tool of tools) {
              expect(tool.description).not.toMatch(advice)
              expect(JSON.stringify(tool.parameters)).not.toMatch(advice)
            }
          }
        }),
        { git: true, config: providerCfg },
      ),
    )
  })
}

it.live("exec declarations and its live catalog exclude denied tools and aliases", () =>
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const sessions = yield* Session.Service
      const prompt = yield* SessionPrompt.Service
      const session = yield* sessions.create({
        title: "Restricted tools",
        permission: ["bash", "skill", "actor", "edit"].map((permission) => ({
          permission,
          pattern: "*",
          action: "deny" as const,
        })),
      })
      yield* llm.tool("exec", { code: "return ALL_TOOLS.map(tool => tool.name)" })
      yield* llm.text("done")
      yield* prompt.prompt({
        agent: "build",
        sessionID: session.id,
        model: ref,
        harness: "codex",
        parts: [{ type: "text", text: "List the available tools" }],
      })
      const tools = ((yield* llm.inputs)[0].tools as WireTool[]).map((entry) => entry.function)
      const exec = tools.find((tool) => tool.name === "exec")!
      const declared = declarations(exec.description)
      expect(declared).toContain("webfetch")
      for (const name of ["actor", "skill", "exec_command", "bash", "apply_patch"]) {
        expect(declared).not.toContain(name)
      }
      const parts = (yield* sessions.messages({ sessionID: session.id })).flatMap((message) => message.parts)
      const result = parts.find((part): part is MessageV2.ToolPart => part.type === "tool" && part.tool === "exec")
      if (result?.state.status !== "completed") throw new Error("exec did not return a catalog")
      const value = result.state.output.match(/<return_value>([\s\S]*?)<\/return_value>/)?.[1]
      expect(JSON.parse(value!)).toEqual(declared)
    }),
    { git: true, config: providerCfg },
  ),
)
