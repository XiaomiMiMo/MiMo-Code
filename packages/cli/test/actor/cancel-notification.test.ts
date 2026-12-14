import { NodeFileSystem } from "@effect/platform-node"
import { FetchHttpClient } from "effect/unstable/http"
import { afterEach, describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Layer, Logger } from "effect"
import { eq, and } from "drizzle-orm"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { GlobalBus, type GlobalEvent } from "../../src/bus/global"
import { Command } from "../../src/command"
import { Config } from "../../src/config"
import { LSP } from "../../src/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "../../src/provider"
import { Env } from "../../src/env"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { SessionID } from "../../src/session/schema"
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
import { ActorStatusChanged } from "../../src/actor/events"
import { ReceiptUpdated } from "../../src/inbox/events"
import { MessageV2 } from "../../src/session/message-v2"
import { ActorExecution, type Execution } from "../../src/actor/execution"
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
import { Database } from "../../src/storage"
import { Instance } from "../../src/project/instance"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { Ripgrep } from "../../src/file/ripgrep"
import { Format } from "../../src/format"
import { provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { TestLLMServer, httpError } from "../lib/llm-server"
import { Inbox } from "../../src/inbox"
import { InboxTable, type InboxRow } from "../../src/inbox/inbox.sql"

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
    startAuth: () => Effect.die("unexpected MCP auth in cancel-notification tests"),
    authenticate: () => Effect.die("unexpected MCP auth in cancel-notification tests"),
    finishAuth: () => Effect.die("unexpected MCP auth in cancel-notification tests"),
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
  const inboxLayer = Inbox.defaultLayer
  return Layer.mergeAll(
    TestLLMServer.layer,
    Actor.layer.pipe(
      Layer.provideMerge(prompt),
      Layer.provide(Worktree.defaultLayer),
      Layer.provideMerge(taskRegistry),
      Layer.provide(TaskRegistry.defaultLayer),
      Layer.provide(SchedulerDefaultLayer),
      Layer.provideMerge(inboxLayer),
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
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
  },
}

function providerCfg(url: string) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

const parentInboxRows = (parentID: SessionID, parentActorID = "main") =>
  Effect.sync(() =>
    Database.use((db) =>
      db
        .select()
        .from(InboxTable)
        .where(and(eq(InboxTable.receiver_session_id, parentID), eq(InboxTable.receiver_actor_id, parentActorID)))
        .all(),
    ),
  )

const notificationText = (row: InboxRow) => {
  if (!row.input_message_id) throw new Error("Notification missing input message")
  return MessageV2.get({ sessionID: row.receiver_session_id, messageID: row.input_message_id }).parts
    .flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
}

const captureParentInbox = (parentID: SessionID, parentActorID = "main") =>
  Effect.gen(function* () {
    const instance = Instance.current
    const arrivals: { inboxID: string; senderActorID: string | undefined; row: InboxRow | undefined }[] = []
    const onArrival = (event: GlobalEvent) => {
      if (event.directory !== instance.directory || event.project !== instance.project.id || event.payload.type !== ReceiptUpdated.type) return
      const properties = ReceiptUpdated.properties.parse(event.payload.properties)
      if (properties.sessionID !== parentID || properties.agentID !== parentActorID || properties.state !== "accepted") return
      const row = Database.use((db) => db.select().from(InboxTable).where(eq(InboxTable.id, properties.receiptId)).get())
      if (row?.type !== "actor_notification") return
      arrivals.push({ inboxID: properties.receiptId, senderActorID: row.sender_actor_id ?? undefined, row })
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => GlobalBus.on("event", onArrival)),
      () => Effect.sync(() => { GlobalBus.off("event", onArrival) }),
    )
    return (count: number, senderActorID?: string) => Effect.sync(() => {
      const delivered = arrivals.filter((arrival) => !senderActorID || arrival.senderActorID === senderActorID)
      expect(delivered).toHaveLength(count)
      expect(new Set(delivered.map(({ inboxID }) => inboxID)).size).toBe(count)
      return delivered.map(({ inboxID, senderActorID, row }) => {
        expect(row).toBeDefined()
        expect(row!.id).toBe(inboxID)
        expect(row!.receiver_session_id).toBe(parentID)
        expect(row!.receiver_actor_id).toBe(parentActorID)
        expect(row!.sender_actor_id).toBe(senderActorID ?? null)
        expect(row!.type).toBe("actor_notification")
        return row!
      })
    })
  })

const observeWake = (sessionID: SessionID, actorID: string) => Effect.gen(function* () {
  const instance = Instance.current
  const started = yield* Deferred.make<void>()
  const finished = yield* Deferred.make<void>()
  let sawRunning = false
  const onStatus = (event: GlobalEvent) => {
    if (event.directory !== instance.directory || event.project !== instance.project.id || event.payload.type !== ActorStatusChanged.type) return
    const properties = ActorStatusChanged.properties.parse(event.payload.properties)
    if (properties.sessionID !== sessionID || properties.actorID !== actorID) return
    if (properties.status === "running" && !sawRunning) {
      sawRunning = true
      Effect.runSync(Deferred.succeed(started, undefined))
    }
    if (sawRunning && properties.status === "idle") {
      Effect.runSync(Deferred.succeed(finished, undefined))
    }
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => GlobalBus.on("event", onStatus)),
    () => Effect.sync(() => { GlobalBus.off("event", onStatus) }),
  )
  return Effect.gen(function* () {
    // Initial idle is not evidence of a completed wake; wait for this turn to
    // start, then for execution release before another notification can arrive.
    yield* Deferred.await(started)
    yield* Deferred.await(finished)
  })
})

describe("Actor cancel notification (T41 unified terminal-status bridge)", () => {
  it.live("[TP-R14-07] a spawn provider error produces one failed notification and a failed wait", () => provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const actor = yield* Actor.Service
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "provider failure" })
      const notifications = yield* captureParentInbox(parent.id)
      yield* llm.error(401, { error: { message: "invalid credential", type: "authentication_error" } })
      const child = yield* actor.spawn({ mode: "subagent", sessionID: parent.id, agentType: "build", task: "fail", context: "none", tools: [], background: true, model: ref })
      expect((yield* Deferred.await(child.outcome)).status).toBe("failure")
      const rows = yield* notifications(1)
      const result = yield* ActorWaiter.Service.use(waiter => waiter.wait({ sessionID: child.sessionID, actor_id: child.actorID })).pipe(Effect.provide(ActorWaiter.defaultLayer))
      expect(result.lastOutcome).toBe("failure")
      expect(result.error).toBeDefined()
      expect(rows).toHaveLength(1)
      expect(notificationText(rows[0])).toContain("failed.")
    }), { git: true, config: providerCfg },
  ))
  it.live("[TP-R14-12] undeliverable terminal notification is logged", () => {
    const messages: string[] = []
    return provideTmpdirServer(Effect.fnUntraced(function* ({ llm }) {
      const actor = yield* Actor.Service
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ title: "missing receiver" })
      yield* llm.text("finished")
      const child = yield* actor.spawn({ mode: "subagent", sessionID: parent.id, parentActorID: "missing-parent", agentType: "build", task: "finish", context: "none", tools: [], background: true, model: ref })
      const outcome = yield* Deferred.await(child.outcome)
      expect(outcome.status).toBe("success")
      expect((yield* parentInboxRows(parent.id, "missing-parent")).length).toBe(0)
      expect(messages.some((message) => message.includes("actor terminal notification failed"))).toBe(true)
    }), { git: true, config: providerCfg }).pipe(
      Effect.provide(Logger.layer([Logger.make((options) => { messages.push(String(options.message)) })])),
    )
  })
  // Desktop tool-step-schema: real inbox-woken execution entry, isolated LLM.
  for (const mode of ["subagent", "peer"] as const) {
    for (const terminal of ["success", "failure", "cancelled"] as const) {
      it.live(`[TP-R14-08] [TP-R14-09] ${mode} continuation settles ${terminal} once`, () => provideTmpdirServer(
        Effect.fnUntraced(function* ({ llm }) {
          const actor = yield* Actor.Service
          const sessions = yield* Session.Service
          const registry = yield* ActorRegistry.Service
          const prompt = yield* SessionPrompt.Service
          const parent = yield* sessions.create({ title: "continued child", permission: [{ permission: "*", pattern: "*", action: "allow" }] })
          yield* registry.register({ sessionID: parent.id, actorID: "owner", mode: "subagent", agent: "build", description: "creating parent", contextMode: "none", background: true, lifecycle: "ephemeral" })
          yield* prompt.prompt({ sessionID: parent.id, agentID: "owner", agent: "build", model: ref, noReply: true, parts: [{ type: "text", text: "Coordinate the child task." }] })
          const notifications = yield* captureParentInbox(parent.id, "owner")
          const mainNotifications = yield* captureParentInbox(parent.id)
          const firstWake = yield* observeWake(parent.id, "owner")
          yield* llm.text("first result")
          const spawned = yield* actor.spawn({ mode, sessionID: parent.id, parentActorID: "owner", agentType: "build", task: "first", context: "none", tools: ["read"], background: true, model: ref })
          yield* Deferred.await(spawned.outcome)
          const first = yield* notifications(1)
          expect(notificationText(first[0])).toContain("first result")
          expect(notificationText(first[0])).toContain("completed")
          yield* firstWake
          const continuedWake = yield* observeWake(parent.id, "owner")
          const before = yield* llm.calls
          if (terminal === "success") {
            // Match the continuation turn only — a plain queue entry can be
            // stolen by a title-generation request (see llm-server isTitleRequest).
            yield* llm.textMatch(({ body }) => JSON.stringify(body.messages).includes('"content":"continue"'), "second result")
          }
          if (terminal === "failure") {
            // Same as success: keep the 401 on the continuation request so a
            // title-generation probe cannot steal it.
            yield* llm.pushMatch(
              ({ body }) => JSON.stringify(body.messages).includes('"content":"continue"'),
              httpError(401, { error: { message: "invalid credential", type: "authentication_error" } }),
            )
          }
          if (terminal === "cancelled") yield* llm.hang
          yield* prompt.prompt({ sessionID: spawned.sessionID, agentID: spawned.actorID, agent: "build", model: ref, noReply: true, parts: [{ type: "text", text: "continue" }] })
          const execution = yield* prompt.loop({ sessionID: spawned.sessionID, agentID: spawned.actorID, notifyParentOnComplete: true }).pipe(Effect.exit, Effect.forkChild)
          if (terminal === "cancelled") {
            for (let i = 0; i < 400 && (yield* llm.calls) === before; i++) yield* Effect.sleep("10 millis")
            expect(yield* llm.calls).toBeGreaterThan(before)
            yield* actor.cancel(spawned.sessionID, spawned.actorID, "forced")
          }
          const exit = yield* Fiber.join(execution)
          expect(Exit.isSuccess(exit)).toBe(terminal === "success")
          const entry = yield* registry.get(spawned.sessionID, spawned.actorID)
          expect(entry?.status).toBe("idle")
          expect(entry?.lastOutcome).toBe(terminal)
          if (terminal === "failure") expect(entry?.lastError).toContain("invalid credential")
          // Continuation settle must rewrite result_message_id after the running
          // transition cleared it. Success always has a delivery. A pure API
          // error with no partial text intentionally leaves it null (TP-R14-11).
          if (terminal === "success") expect(entry?.resultMessageID).toBeDefined()
          if (terminal === "failure") expect(entry?.resultMessageID).toBeUndefined()
          yield* actor.cancel(spawned.sessionID, spawned.actorID, "forced")
          const rows = yield* notifications(2)
          expect(rows.slice(0, first.length)).toEqual(first)
          const added = rows.filter((row) => !first.some((previous) => previous.id === row.id))
          expect(added).toHaveLength(1)
          // owner may notify main after its own wake; only child misrouting is forbidden.
          yield* mainNotifications(0, spawned.actorID)
          const text = notificationText(added[0])
          expect(text).toContain(terminal === "success" ? "completed" : terminal === "failure" ? "failed" : "cancelled")
          if (terminal === "success") expect(text).toContain("second result")
          yield* continuedWake
          if (terminal === "cancelled") {
            const resumedWake = yield* observeWake(parent.id, "owner")
            yield* llm.textMatch(({ body }) => JSON.stringify(body.messages).includes('"content":"new turn"'), "after cancellation")
            yield* prompt.prompt({ sessionID: spawned.sessionID, agentID: spawned.actorID, agent: "build", model: ref, noReply: true, parts: [{ type: "text", text: "new turn" }] })
            yield* prompt.loop({ sessionID: spawned.sessionID, agentID: spawned.actorID, notifyParentOnComplete: true })
            const next = yield* notifications(3)
            expect(next.slice(0, rows.length)).toEqual(rows)
            const resumed = next.filter((row) => !rows.some((previous) => previous.id === row.id))
            expect(resumed).toHaveLength(1)
            expect(notificationText(resumed[0])).toContain("completed")
            expect(notificationText(resumed[0])).toContain("after cancellation")
            yield* resumedWake
            yield* mainNotifications(0, spawned.actorID)
          }
        }), { git: true, config: providerCfg },
      ), 30_000)
    }
  }

  // Delivery evidence must survive a real consumer deleting the inbox row.
  it.live("successful background subagent still notifies parent exactly once (completed)", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const actor = yield* Actor.Service
        const session = yield* Session.Service

        const parent = yield* session.create({
          title: "cancel-notify-success",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })

        const notifications = yield* captureParentInbox(parent.id)
        const prompt = yield* SessionPrompt.Service
        yield* prompt.prompt({ sessionID: parent.id, agent: "build", model: ref, noReply: true, parts: [{ type: "text", text: "coordinate the child" }] })
        yield* llm.text("**Status**: success\n**Summary**: done")

        const result = yield* actor.spawn({
          mode: "subagent",
          sessionID: parent.id,
          agentType: "build",
          task: "quick task",
          description: "successful task",
          context: "none",
          tools: ["read"],
          background: true,
          model: ref,
        })

        yield* Deferred.await(result.outcome)

        const rows = yield* notifications(1)
        const text = notificationText(rows[0])
        expect(text).toContain("completed")
        expect(text).toContain("**Summary**: done")

        yield* prompt.loop({ sessionID: parent.id, agentID: "main" })
        const settled = yield* parentInboxRows(parent.id)
        expect(settled).toHaveLength(1)
        expect(settled[0].state).toBe("settled")
        expect(settled[0].consumed).toBe(true)
        expect(settled[0].delivery_message_id).toBeTruthy()
        expect(yield* notifications(1)).toEqual(rows)
        const messages = yield* session.messages({ sessionID: parent.id, agentID: "main" })
        const consumed = messages.flatMap((message) => message.parts
          .filter((part) => part.type === "text" && part.synthetic && part.text === text)
          .map((part) => ({ info: message.info, part })))
        expect(consumed).toHaveLength(1)
        expect(consumed[0].info).toMatchObject({ role: "user", agent: "build", model: ref })
      }),
      { git: true, config: providerCfg },
    ),
  )

  // Regression guard: a background subagent whose turn reports a failure status
  // still notifies the parent EXACTLY once (no double-notify introduced by the
  // unified terminal path). An LLM-level error is absorbed by the prompt (the
  // turn still completes), so the faithful, deterministic "non-success" signal
  // the actor surfaces is a reported `Status: failed` on an otherwise completed
  // turn — assert that carries through as a single actor_notification.
  it.live("[TP-R14-07] background subagent reporting failure still notifies parent exactly once", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const actor = yield* Actor.Service
        const session = yield* Session.Service

        const parent = yield* session.create({
          title: "cancel-notify-fail",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })

        const notifications = yield* captureParentInbox(parent.id)
        yield* llm.text("**Status**: failed\n**Summary**: could not complete")

        const result = yield* actor.spawn({
          mode: "subagent",
          sessionID: parent.id,
          agentType: "build",
          task: "will report failure",
          description: "failing task",
          context: "none",
          tools: ["read"],
          background: true,
          model: ref,
        })

        yield* Deferred.await(result.outcome)

        const rows = yield* notifications(1)
        expect(rows.length).toBe(1)
        expect(rows[0].type).toBe("actor_notification")
        const text = notificationText(rows[0])
        expect(text).toContain("failed")
      }),
      { git: true, config: providerCfg },
    ),
  )

  // Core T41 assertion: cancelling a running background peer produces EXACTLY
  // ONE actor_notification{cancelled} to its parent's main inbox. Runs last
  // because it hangs the shared TestLLMServer request until forced-cancel
  // aborts it.
  it.live("cancelling a running background peer notifies parent exactly once (cancelled)", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ llm }) {
        const actor = yield* Actor.Service
        const session = yield* Session.Service

        const parent = yield* session.create({
          title: "cancel-notify-peer",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })

        const notifications = yield* captureParentInbox(parent.id)
        // Make the spawn turn hang so the actor stays running until we cancel.
        yield* llm.hang

        const result = yield* actor.spawn({
          mode: "peer",
          sessionID: parent.id,
          agentType: "build",
          task: "long running peer",
          description: "cancellable peer task",
          context: "none",
          tools: ["read"],
          background: true,
          model: ref,
        })

        // Wait until the actor is actually running (LLM request in flight).
        yield* Effect.gen(function* () {
          for (let i = 0; i < 400; i++) {
            const calls = yield* llm.calls
            if (calls > 0) return
            yield* Effect.sleep("25 millis")
          }
        })

        yield* actor.cancel(result.sessionID, result.actorID, "forced")

        // Desktop tool-step-schema regressions [TP-R14-09] [TP-R14-10].
        const outcome = yield* Deferred.await(result.outcome)
        expect(outcome.status).toBe("cancelled")
        yield* actor.cancel(result.sessionID, result.actorID, "forced")

        const rows = yield* notifications(1)
        expect(rows.length).toBe(1)
        expect(rows[0].type).toBe("actor_notification")
        const text = notificationText(rows[0])
        expect(text).toContain("<actor-notification>")
        expect(text).toContain("cancellable peer task")
        expect(text).toContain("cancelled")
      }),
      { git: true, config: providerCfg },
    ),
  )
})
