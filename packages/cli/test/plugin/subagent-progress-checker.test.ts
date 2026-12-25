import { withEnv } from "../lib/env"
import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import { AppRuntime } from "../../src/effect/app-runtime"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { tmpdir } from "../fixture/fixture"
import path from "path"
import { SubagentProgressCheckerPlugin } from "../../src/plugin/subagent-progress-checker"
import { tasksDir, progressPath } from "../../src/session/checkpoint-paths"
import type { SessionID } from "../../src/session/schema"
import { matchesActor } from "../../src/plugin/matcher"
import { buildProgressDiffItems } from "../../src/session/checkpoint-progress-reconcile"

async function withSession<T>(fn: (sessionID: SessionID) => Promise<T>): Promise<T> {
  await using tmp = await tmpdir()
  return Instance.provide({
    directory: tmp.path,
    fn: async () => {
      const { id } = await AppRuntime.runPromise(Session.Service.use((svc) => svc.create()))
      await fs.mkdir(tasksDir(id), { recursive: true })
      try {
        return await fn(id)
      } finally {
        await fs.rm(tasksDir(id), { recursive: true, force: true })
        await Instance.dispose()
      }
    },
  })
}

// The hook reads the memory write switch through the plugin client, so the stub
// has to answer /config. `disableWrite: undefined` models a config with no memory
// section at all — the backward-compatible default (writing enabled).
async function getHooks(disableWrite?: boolean) {
  const client = {
    config: {
      get: async () => ({
        data: disableWrite === undefined ? {} : { memory: { disable_write: disableWrite } },
      }),
    },
  }
  return await SubagentProgressCheckerPlugin({ client } as never)
}

function makeInput(sessionID: SessionID, task_id?: string, canWrite?: boolean) {
  return {
    sessionID,
    actorID: "actor-test",
    agentType: "general",
    mode: "subagent" as const,
    lifecycle: "ephemeral" as const,
    task: "find error recovery",
    description: "Find error recovery",
    finalText: "(done)",
    outcome: "success" as const,
    iteration: 0,
    ...(task_id !== undefined ? { task_id } : {}),
    ...(canWrite !== undefined ? { canWrite } : {}),
  }
}

async function hook(disableWrite?: boolean) {
  const reg = (await getHooks(disableWrite))["actor.postStop"]
  if (!reg || typeof reg === "function") throw new Error("expected object form")
  return reg.run
}

describe("automatic task progress", () => {
  test("unbound, invalid, read-only and disabled tasks never write or re-enter", async () => {
    await withSession(async (sid) => {
      for (const [id, writable, disabled] of [
        [undefined, true, false],
        ["invalid", true, false],
        ["T4", false, false],
        ["T4", true, true],
      ] as const) {
        const run = await hook(disabled)
        const output = {}
        await run(makeInput(sid, id, writable), output)
        expect(output).toEqual({})
        expect(await fs.readdir(tasksDir(sid))).toEqual([])
      }
    })
  })

  test("records the original delivery once without requesting a model turn", async () => {
    await withSession(async (sid) => {
      const run = await hook()
      const input = makeInput(sid, "T4")
      const output = {}
      await run(input, output)
      expect(output).toEqual({})
      const file = progressPath(sid, "T4")
      const body = await fs.readFile(file, "utf8")
      expect(body).toMatch(/^---\nwritten-at: \d+\n---\n/)
      expect(body).toContain("Find error recovery")
      expect(body).toContain("(done)")
      expect(await buildProgressDiffItems(sid)).toMatchObject([{ taskId: "T4", status: "NEW" }])
      await run(input, {})
      await run({ ...input, iteration: 1, finalText: "housekeeping" }, {})
      expect(await fs.readFile(file, "utf8")).toBe(body)
    })
  })

  test("concurrent deliveries preserve previous notes and advance written-at", async () => {
    await withSession(async (sid) => {
      const file = progressPath(sid, "T2.1")
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, "---\nwritten-at: 10\n---\nPrior note\n")
      const run = await hook(false)
      const input = makeInput(sid, "T2.1", true)
      await Promise.all(["first", "second"].map((actorID) => run({ ...input, actorID, finalText: actorID }, {})))
      const body = await fs.readFile(file, "utf8")
      expect(body.match(/written-at:/g)).toHaveLength(1)
      expect(body).not.toContain("written-at: 10\n")
      for (const text of ["Prior note", "first", "second"]) expect(body).toContain(text)
    })
  })

  test("redacts credentials and fences embedded Markdown in a delivered result", async () => {
    await withSession(async (sid) => {
      const run = await hook()
      await run({ ...makeInput(sid, "T1"), finalText: "api_key=example123456789\n```" }, {})
      const body = await fs.readFile(progressPath(sid, "T1"), "utf8")
      expect(body).not.toContain("example123456789")
      expect(body).toContain("````")
    })
  })
})

describe("SubagentProgressCheckerPlugin matcher (C1 regression)", () => {
  test("matcher fires for built-in subagents (general / explore / build)", async () => {
    const hooks = await getHooks()
    const reg = hooks["actor.postStop"]
    if (!reg || typeof reg === "function") throw new Error("expected matcher form")
    const matcher = (reg as { matcher?: import("@mimo-ai/plugin").ActorMatcher }).matcher
    for (const at of ["general", "explore", "build"]) {
      expect(matchesActor(matcher, { mode: "subagent", agentType: at })).toBe(true)
    }
  })

  test("matcher excludes internal subagents that lack task_id semantics", async () => {
    const hooks = await getHooks()
    const reg = hooks["actor.postStop"]
    if (!reg || typeof reg === "function") throw new Error("expected matcher form")
    const matcher = (reg as { matcher?: import("@mimo-ai/plugin").ActorMatcher }).matcher
    for (const at of ["checkpoint-writer", "title", "summary", "dream", "distill", "compaction", "main"]) {
      expect(matchesActor(matcher, { mode: "subagent", agentType: at })).toBe(false)
    }
  })

  test("matcher fires for user-defined custom subagents (not built-in, not in exclude list)", async () => {
    const hooks = await getHooks()
    const reg = hooks["actor.postStop"]
    if (!reg || typeof reg === "function") throw new Error("expected matcher form")
    const matcher = (reg as { matcher?: import("@mimo-ai/plugin").ActorMatcher }).matcher
    expect(matchesActor(matcher, { mode: "subagent", agentType: "my-custom-reviewer" })).toBe(true)
  })
})

withEnv({ MIMOCODE_ENABLE_MEMORY: "1" })
