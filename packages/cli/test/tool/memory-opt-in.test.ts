import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "../../src/agent/agent"
import { Command } from "../../src/command"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { Flag } from "../../src/flag/flag"
import { isMemoryWriteEnabled } from "../../src/memory/write-gate"
import { ToolRegistry } from "../../src/tool"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { withEnv } from "../lib/env"

const it = testEffect(
  Layer.mergeAll(ToolRegistry.defaultLayer, Agent.defaultLayer, Command.defaultLayer, CrossSpawnSpawner.defaultLayer),
)

for (const [name, memory, tool, enabled] of [
  ["default", undefined, undefined, false],
  ["tool alone", undefined, "1", false],
  ["explicit opt-in", "1", undefined, true],
  ["tool opt-out", "true", "0", true],
] as const) {
  describe(name, () => {
    withEnv({ MIMOCODE_ENABLE_MEMORY: memory, MIMOCODE_ENABLE_MEMORY_TOOL: tool, MIMOCODE_DISABLE_CHECKPOINT: undefined })
    it.live("gates memory, commands, agents and checkpoints together", () =>
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const commands = yield* Command.Service
          const agents = yield* Agent.Service
          const registry = yield* ToolRegistry.Service
          expect(Flag.checkpointEnabled).toBe(enabled)
          expect(isMemoryWriteEnabled({ memory: { disable_write: false } })).toBe(enabled)
          expect(isMemoryWriteEnabled({ memory: { disable_write: true } })).toBe(false)
          for (const command of ["dream", "distill", "rebuild"]) {
            expect(!!(yield* commands.get(command))).toBe(enabled)
          }
          for (const agent of ["dream", "distill", "checkpoint-writer"]) {
            expect(!!(yield* agents.get(agent))).toBe(enabled)
          }
          expect((yield* registry.all()).some((item) => item.id === "memory")).toBe(enabled && tool !== "0")
        }),
      ),
    )
  })
}
