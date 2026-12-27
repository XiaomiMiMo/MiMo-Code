import { withEnv } from "../lib/env"
import { NodeFileSystem } from "@effect/platform-node"
import { FetchHttpClient } from "effect/unstable/http"
import { afterEach, describe, expect } from "bun:test"
import { Deferred, Effect, Layer } from "effect"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { Command } from "../../src/command"
import { Config } from "../../src/config"
import { LSP } from "../../src/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "../../src/provider"
import { Env } from "../../src/env"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Question } from "../../src/question"
import { Todo } from "../../src/session/todo"
import { Session } from "../../src/session"
import { LLM } from "../../src/session/llm"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import { SessionPrune } from "../../src/session/prune"
import { SessionSummary } from "../../src/session/summary"
import { Instruction } from "../../src/session/instruction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { defaultLayer as CronBridgeDefaultLayer } from "../../src/session/cron-bridge"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { Goal } from "../../src/session/goal"
import { SessionStatus } from "../../src/session/status"
import { Skill } from "../../src/skill"
import { SystemPrompt } from "../../src/session/system"
import { Snapshot } from "../../src/snapshot"
import { ToolRegistry } from "../../src/tool"
import { Truncate } from "../../src/tool"
import { ActorRegistry } from "../../src/actor/registry"
import { ActorWaiter } from "../../src/actor/waiter"
import { Actor } from "../../src/actor/spawn"
import { Worktree } from "../../src/worktree"
import { Memory } from "../../src/memory"
import { History } from "../../src/history"
import { Team } from "../../src/team"
import { SessionCheckpoint } from "../../src/session/checkpoint"
import { SessionCompaction } from "../../src/session/compaction"
import { TaskRegistry } from "../../src/task/registry"
import { defaultLayer as SchedulerDefaultLayer } from "../../src/cron/scheduler"
import { Auth } from "../../src/auth"
import { Instance } from "../../src/project/instance"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { Ripgrep } from "../../src/file/ripgrep"
import { Format } from "../../src/format"
import { provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"
import { Inbox } from "../../src/inbox"
import { progressPath } from "../../src/session/checkpoint-paths"

afterEach(async () => {
  await Instance.disposeAll()
})

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
    recordSessionDiff: () => Effect.succeed([]),
  }),
)

const mcp = Layer.succeed(
  MCP.Service,
  MCP.Service.of({
    status: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
    tools: () => Effect.succeed({}),
    prompts: () => Effect.succeed({}),
    resources: () => Effect.succeed({}),
    add: () => Effect.succeed({ status: { status: "disabled" as const } }),
    connect: () => Effect.void,
    disconnect: () => Effect.void,
    getPrompt: () => Effect.succeed(undefined),
    readResource: () => Effect.succeed(undefined),
    startAuth: () => Effect.die("unexpected MCP auth in repro"),
    authenticate: () => Effect.die("unexpected MCP auth in repro"),
    finishAuth: () => Effect.die("unexpected MCP auth in repro"),
    removeAuth: () => Effect.void,
    supportsOAuth: () => Effect.succeed(false),
    hasStoredTokens: () => Effect.succeed(false),
    getAuthStatus: () => Effect.succeed("not_authenticated" as const),
  }),
)

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const status = SessionStatus.layer.pipe(Layer.provideMerge(Bus.layer))
const run = SessionRunState.layer.pipe(Layer.provide(status))
const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)

function makeLayer() {
  const deps = Layer.mergeAll(
    Session.defaultLayer,
    Snapshot.defaultLayer,
    LLM.defaultLayer,
    Env.defaultLayer,
    AgentSvc.defaultLayer,
    Command.defaultLayer,
    Permission.defaultLayer,
    Plugin.defaultLayer,
    Config.defaultLayer,
    ProviderSvc.defaultLayer,
    lsp,
    mcp,
    AppFileSystem.defaultLayer,
    status,
  ).pipe(Layer.provideMerge(infra))
  const question = Question.layer.pipe(Layer.provideMerge(deps))
  const todo = Todo.layer.pipe(Layer.provideMerge(deps))
  const checkpoint = SessionCheckpoint.defaultLayer
  const taskRegistry = ActorRegistry.defaultLayer
  const taskWaiter = ActorWaiter.defaultLayer
  const team = Team.defaultLayer
  const registry = ToolRegistry.layer.pipe(
    Layer.provide(Skill.defaultLayer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(CrossSpawnSpawner.defaultLayer),
    Layer.provide(Ripgrep.defaultLayer),
    Layer.provide(Format.defaultLayer),
    Layer.provide(taskRegistry),
    Layer.provide(taskWaiter),
    Layer.provide(team),
    Layer.provide(checkpoint),
    Layer.provide(Memory.defaultLayer),
    Layer.provide(History.defaultLayer),
    Layer.provide(TaskRegistry.defaultLayer),
    Layer.provide(SchedulerDefaultLayer),
    Layer.provide(Auth.defaultLayer),
    Layer.provideMerge(todo),
    Layer.provideMerge(question),
    Layer.provideMerge(deps),
  )
  const trunc = Truncate.layer.pipe(Layer.provideMerge(deps))
  const proc = SessionProcessor.layer.pipe(Layer.provide(summary), Layer.provideMerge(deps))
  const prune = SessionPrune.layer.pipe(Layer.provide(checkpoint), Layer.provideMerge(deps))
  const prompt = SessionPrompt.layer.pipe(
    Layer.provide(CronBridgeDefaultLayer),
    Layer.provide(Goal.defaultLayer),
    Layer.provide(SessionRevert.defaultLayer),
    Layer.provide(summary),
    Layer.provide(checkpoint),
    Layer.provide(SessionCompaction.defaultLayer),
    Layer.provide(team),
    Layer.provide(taskRegistry),
    Layer.provideMerge(run),
    Layer.provideMerge(prune),
    Layer.provideMerge(proc),
    Layer.provideMerge(registry),
    Layer.provideMerge(trunc),
    Layer.provide(Instruction.defaultLayer),
    Layer.provide(SystemPrompt.defaultLayer),
    Layer.provide(Inbox.defaultLayer),
    Layer.provideMerge(deps),
  )
  return Layer.mergeAll(
    TestLLMServer.layer,
    AgentSvc.defaultLayer,
    Actor.layer.pipe(
      Layer.provideMerge(prompt),
      Layer.provide(Worktree.defaultLayer),
      Layer.provideMerge(taskRegistry),
      Layer.provideMerge(TaskRegistry.defaultLayer),
      Layer.provide(Inbox.defaultLayer),
    ),
  ).pipe(Layer.provide(summary))
}

const it = testEffect(makeLayer())

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: { apiKey: "test-key", baseURL: "http://localhost:1/v1" },
    },
  },
}

function providerCfg(url: string) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: { ...cfg.provider.test, options: { ...cfg.provider.test.options, baseURL: url } },
    },
  }
}

describe("postStop progress.md is gated by the subagent's write permission", () => {
  it.live("explore disables write/edit; general keeps them", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* () {
        const agents = yield* AgentSvc.Service
        const explore = yield* agents.get("explore")
        const general = yield* agents.get("general")

        const toolIds = ["read", "write", "edit", "bash"]
        const exploreDisabled = Permission.disabled(toolIds, explore.permission)
        const generalDisabled = Permission.disabled(toolIds, general.permission)

        // explore ("*":deny) strips write+edit.
        expect(exploreDisabled.has("write")).toBe(true)
        expect(exploreDisabled.has("edit")).toBe(true)
        expect(exploreDisabled.has("read")).toBe(false) // read explicitly allowed
        expect(exploreDisabled.has("bash")).toBe(false) // bash explicitly allowed (fallback path)

        // general ("*":allow) keeps write+edit.
        expect(generalDisabled.has("write")).toBe(false)
        expect(generalDisabled.has("edit")).toBe(false)
      }),
      { git: true, config: providerCfg },
    ),
  )

  it.live("a task-bound text reply needs just one model request", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const session = yield* (yield* Session.Service).create()
        const task = yield* (yield* TaskRegistry.Service).create({ session_id: session.id, summary: "review" })
        yield* llm.text("**Status**: blocked\n**Summary**: needs input")
        const child = yield* (yield* Actor.Service).spawn({
          mode: "subagent",
          sessionID: session.id,
          agentType: "general",
          task: "review the change",
          context: "none",
          tools: "INHERIT",
          background: false,
          model: ref,
          task_id: task.id,
        })
        const result = yield* Deferred.await(child.outcome).pipe(Effect.timeout("30 seconds"))
        expect(result.status).toBe("success")
        expect(yield* llm.calls).toBe(1)
        const body = yield* (yield* AppFileSystem.Service).readFileString(progressPath(session.id, task.id))
        expect(body).toContain("**Status**: blocked")
      }),
      { git: true, config: providerCfg },
    ),
  )

  it.live("general journals the actual command and final result without a postStop model turn", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const actor = yield* Actor.Service
        const session = yield* Session.Service
        const tasks = yield* TaskRegistry.Service

        const parent = yield* session.create({ title: "general progress repro" })
        const task = yield* tasks.create({ session_id: parent.id, summary: "probe" })

        const target = progressPath(parent.id, task.id)

        yield* llm.tool("bash", { command: "printf example" })
        yield* llm.text("**Status**: partial\n**Summary**: checked example")

        const result = yield* actor.spawn({
          mode: "subagent",
          sessionID: parent.id,
          agentType: "general",
          task: "do the work",
          context: "none",
          tools: "INHERIT",
          background: false,
          model: ref,
          task_id: task.id,
        })
        expect(result.actorID).toBe("general-1")

        const outcome = yield* Deferred.await(result.outcome).pipe(Effect.timeout("30 seconds"))
        expect(outcome.status).toBe("success")
        expect(yield* llm.calls).toBe(2)
        const fs = yield* AppFileSystem.Service
        const body = yield* fs.readFileString(target)
        expect(body).toContain("printf example")
        expect(body).toContain("**Status**: partial")
        expect(body).toContain("checked example")
        for (const section of [
          "## §1 Task identity",
          "## §2 Subagent intent",
          "## §3 Files and code sections",
          "## §4 Verbatim commands",
          "## §5 Outcome and discoveries",
        ]) {
          expect(body).toContain(section)
        }
      }),
      { git: true, config: providerCfg },
    ),
  )

  it.live("explore bound to task_id skips the progress check (no journal, clean finish)", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const actor = yield* Actor.Service
        const session = yield* Session.Service
        const tasks = yield* TaskRegistry.Service

        const parent = yield* session.create({ title: "explore progress skip" })
        const task = yield* tasks.create({ session_id: parent.id, summary: "probe" })
        const target = progressPath(parent.id, task.id)

        // Single turn: explore delivers findings as finalText. postStop must NOT re-prompt
        // (canWrite=false → checker skips), so one terminal turn is all that's consumed.
        // Extra slack turns are provided but should go unused.
        yield* llm.text("**Status**: success\n**Summary**: explored, findings in body")
        yield* llm.text("**Status**: success\n**Summary**: (unused)")
        yield* llm.text("**Status**: success\n**Summary**: (unused)")

        const result = yield* actor.spawn({
          mode: "subagent",
          sessionID: parent.id,
          agentType: "explore",
          task: "look around",
          context: "none",
          tools: "INHERIT",
          background: false,
          model: ref,
          task_id: task.id,
        })
        expect(result.actorID).toBe("explore-1")

        const outcome = yield* Deferred.await(result.outcome).pipe(Effect.timeout("30 seconds"))
        // Spawn completes cleanly (not stuck on an impossible write nudge).
        expect(outcome.status).toBe("success")

        // Zero wasted re-entries: a skipped read-only agent consumes exactly ONE LLM turn
        // (the single delivery turn). The old re-prompt loop would have consumed more.
        // The 2 extra scripted slack turns above must go unused.
        const turns = yield* llm.calls
        expect(turns).toBe(1)

        const fs = yield* AppFileSystem.Service
        const exists = yield* fs.existsSafe(target)
        // No journal: read-only explore is not asked to maintain task progress.
        expect(exists).toBe(false)
      }),
      { git: true, config: providerCfg },
    ),
  )

  it.live("memory writing disabled → task-bound general is never asked for a journal (no postStop loop)", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const actor = yield* Actor.Service
        const session = yield* Session.Service
        const tasks = yield* TaskRegistry.Service

        const parent = yield* session.create({ title: "writing off, no nudge" })
        const task = yield* tasks.create({ session_id: parent.id, summary: "probe" })
        const target = progressPath(parent.id, task.id)

        for (let i = 0; i < 6; i++) {
          yield* llm.text("**Status**: success\n**Summary**: did the work, no journal expected")
        }

        const result = yield* actor.spawn({
          mode: "subagent",
          sessionID: parent.id,
          agentType: "general",
          task: "do the work",
          context: "none",
          tools: "INHERIT",
          background: false,
          model: ref,
          task_id: task.id,
        })

        const outcome = yield* Deferred.await(result.outcome).pipe(Effect.timeout("30 seconds"))
        expect(outcome.status).toBe("success")

        expect(yield* llm.calls).toBe(1)
        const sent = JSON.stringify(yield* llm.inputs)
        expect(sent).not.toContain("write the task progress journal")
        expect(sent).not.toContain("is missing required sections")

        const fs = yield* AppFileSystem.Service
        expect(yield* fs.existsSafe(target)).toBe(false)
      }),
      { git: true, config: (url) => ({ ...providerCfg(url), memory: { disable_write: true } }) },
    ),
  )
})

withEnv({ MIMOCODE_ENABLE_MEMORY: "1" })
