import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import type { Provider } from "../../src/provider"
import { Storage } from "../../src/storage"
import { Snapshot } from "../../src/snapshot"
import { Session as SessionNs } from "../../src/session"
import { LLM } from "../../src/session/llm"
import { SessionProcessor } from "../../src/session/processor"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary, snapshotRange } from "../../src/session/summary"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, type SessionID } from "../../src/session/schema"
import { ProviderID, ModelID } from "../../src/provider/schema"
import { Log } from "../../src/util"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"

void Log.init({ print: false })

const ref = { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model") }

function makeHarness() {
  let inFlight = 0
  let maxInFlight = 0
  let messagesCalls = 0
  let gate: Deferred.Deferred<void> | undefined
  let firstStarted: Deferred.Deferred<void> | undefined
  const diffCalls: Array<{ from: string; to: string; patches?: boolean }> = []

  const snapshotStub = Layer.succeed(
    Snapshot.Service,
    Snapshot.Service.of({
      init: () => Effect.void,
      cleanup: () => Effect.void,
      track: () => Effect.succeed(undefined),
      patch: () => Effect.succeed({ hash: "", files: [] }),
      restore: () => Effect.void,
      revert: () => Effect.void,
      diff: () => Effect.succeed(""),
      diffFull: (from, to, options) =>
        Effect.gen(function* () {
          inFlight++
          if (inFlight > maxInFlight) maxInFlight = inFlight
          diffCalls.push({ from, to, patches: options?.patches })
          if (firstStarted) yield* Deferred.succeed(firstStarted, undefined)
          const activeGate = gate
          if (activeGate) yield* Deferred.await(activeGate)
          return [
            {
              file: `${from}->${to}.ts`,
              patch: options?.patches === false ? "" : `diff ${from} ${to}`,
              additions: to.length,
              deletions: from.length,
              status: "modified" as const,
            },
          ]
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              inFlight--
            }),
          ),
        ),
    }),
  )

  const spiedSession = Layer.effect(
    SessionNs.Service,
    Effect.gen(function* () {
      const base = yield* SessionNs.Service
      return SessionNs.Service.of({
        ...base,
        messages: (input) => {
          messagesCalls++
          return base.messages(input)
        },
      })
    }),
  ).pipe(Layer.provide(SessionNs.defaultLayer))

  const env = Layer.mergeAll(
    SessionNs.defaultLayer,
    Storage.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    SessionSummary.layer.pipe(
      Layer.provide(spiedSession),
      Layer.provide(snapshotStub),
      Layer.provide(Storage.defaultLayer),
    ),
  ).pipe(Layer.provideMerge(Bus.layer))

  return {
    env,
    reset() {
      inFlight = 0
      maxInFlight = 0
      messagesCalls = 0
      gate = undefined
      firstStarted = undefined
      diffCalls.length = 0
    },
    setGate(d: Deferred.Deferred<void> | undefined) {
      gate = d
    },
    setFirstStarted(d: Deferred.Deferred<void> | undefined) {
      firstStarted = d
    },
    get maxInFlight() {
      return maxInFlight
    },
    get messagesCalls() {
      return messagesCalls
    },
    get diffCalls() {
      return diffCalls
    },
  }
}

const harness = makeHarness()
const it = testEffect(harness.env)

const addTurn = Effect.fn("addTurn")(function* (input: {
  sessionID: SessionID
  agentID?: string
  steps: Array<{ start?: string; finish?: string }>
  timeBase: number
  title?: string
}) {
  const ssn = yield* SessionNs.Service
  const agentID = input.agentID ?? "main"
  const userID = MessageID.ascending()
  yield* ssn.updateMessage({
    id: userID,
    role: "user" as const,
    sessionID: input.sessionID,
    agentID,
    agent: "build",
    model: ref,
    ...(input.title ? { summary: { title: input.title, diffs: [] } } : {}),
    time: { created: input.timeBase },
  })
  yield* ssn.updatePart({
    id: PartID.ascending(),
    messageID: userID,
    sessionID: input.sessionID,
    type: "text",
    text: "x".repeat(256),
  })

  for (let i = 0; i < input.steps.length; i++) {
    const step = input.steps[i]!
    const asstID = MessageID.ascending()
    yield* ssn.updateMessage({
      id: asstID,
      role: "assistant" as const,
      sessionID: input.sessionID,
      agentID,
      agent: "build",
      mode: agentID === "main" ? "primary" : "default",
      modelID: ref.modelID,
      providerID: ref.providerID,
      parentID: userID,
      time: { created: input.timeBase + i * 2 + 1, completed: input.timeBase + i * 2 + 2 },
      finish: "end_turn",
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      path: { cwd: "/", root: "/" },
      cost: 0,
    })
    if (step.start !== undefined) {
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: asstID,
        sessionID: input.sessionID,
        type: "step-start",
        snapshot: step.start,
      })
    }
    yield* ssn.updatePart({
      id: PartID.ascending(),
      messageID: asstID,
      sessionID: input.sessionID,
      type: "text",
      text: "output payload ".repeat(100),
    })
    if (step.finish !== undefined) {
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: asstID,
        sessionID: input.sessionID,
        type: "step-finish",
        reason: "stop",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        snapshot: step.finish,
      })
    }
  }

  return userID
})

describe("SessionSummary coalescing and targeted SQLite reads", () => {
  it.live(
    "coalesces concurrent summarize calls per session with latest-wins semantics and zero overlap",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        harness.reset()
        const ssn = yield* SessionNs.Service
        const summary = yield* SessionSummary.Service
        const info = yield* ssn.create({})

        const user1 = yield* addTurn({
          sessionID: info.id,
          steps: [{ start: "s1-a", finish: "s1-b" }],
          timeBase: 1_000,
        })

        const gate = yield* Deferred.make<void>()
        const firstStarted = yield* Deferred.make<void>()
        harness.setGate(gate)
        harness.setFirstStarted(firstStarted)

        // Start pass 1 and wait until it enters diffFull.
        const f1 = yield* Effect.forkChild(summary.summarize({ sessionID: info.id, messageID: user1 }))
        yield* Deferred.await(firstStarted)

        // While pass 1 is blocked, add a second turn and fire 8 overlapping summarize triggers.
        const user2 = yield* addTurn({
          sessionID: info.id,
          steps: [{ start: "s2-a", finish: "s2-b" }],
          timeBase: 2_000,
        })
        const user3 = yield* addTurn({
          sessionID: info.id,
          steps: [{ start: "s3-a", finish: "s3-b" }],
          timeBase: 3_000,
        })

        const queued = yield* Effect.forEach(
          [user1, user2, user1, user2, user2, user3, user2, user3],
          (messageID) => Effect.forkChild(summary.summarize({ sessionID: info.id, messageID })),
        )
        // Let queued fibers register against the inflight slot before releasing the gate.
        yield* Effect.yieldNow
        yield* Effect.yieldNow

        // Release gate for both pass 1 and the single trailing pass.
        harness.setGate(undefined)
        yield* Deferred.succeed(gate, undefined)

        yield* Fiber.join(f1)
        yield* Effect.forEach(queued, (f) => Fiber.join(f))

        // Never ran concurrently for the same session.
        expect(harness.maxInFlight).toBe(1)
        // Never loaded full session messages through Session.messages.
        expect(harness.messagesCalls).toBe(0)
        // Pass 1: 1 diffFull (single turn reused whole=own: s1-a -> s1-b).
        // Trailing pass (latest-wins = user3): 2 diffFull calls (whole: s1-a -> s3-b, own: s3-a -> s3-b).
        // Total = 3 diffFull calls (not 9+ overlapping passes!).
        expect(harness.diffCalls).toEqual([
          { from: "s1-a", to: "s1-b", patches: false },
          { from: "s1-a", to: "s3-b", patches: false },
          { from: "s3-a", to: "s3-b", patches: false },
        ])

        // Session summary and latest user message summary reflect the trailing pass.
        const updatedSession = yield* ssn.get(info.id)
        expect(updatedSession.summary).toMatchObject({
          additions: "s3-b".length,
          deletions: "s1-a".length,
          files: 1,
        })
        const all = yield* ssn.messages({ sessionID: info.id, agentID: "main" })
        const u3 = all.find((m) => m.info.id === user3)
        expect(u3?.info.role === "user" ? u3.info.summary?.diffs : undefined).toEqual([
          {
            file: "s3-a->s3-b.ts",
            patch: "",
            additions: "s3-b".length,
            deletions: "s3-a".length,
            status: "modified",
          },
        ])
      }),
    ),
  )

  it.live(
    "runs summarize concurrently across distinct sessions without cross-session blocking",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        harness.reset()
        const ssn = yield* SessionNs.Service
        const summary = yield* SessionSummary.Service
        const sA = yield* ssn.create({})
        const sB = yield* ssn.create({})
        const uA = yield* addTurn({ sessionID: sA.id, steps: [{ start: "a1", finish: "a2" }], timeBase: 1_000 })
        const uB = yield* addTurn({ sessionID: sB.id, steps: [{ start: "b1", finish: "b2" }], timeBase: 1_000 })

        const gate = yield* Deferred.make<void>()
        harness.setGate(gate)

        const fA = yield* Effect.forkChild(summary.summarize({ sessionID: sA.id, messageID: uA }))
        const fB = yield* Effect.forkChild(summary.summarize({ sessionID: sB.id, messageID: uB }))

        // Wait briefly until both fibers enter diffFull concurrently.
        for (let i = 0; i < 20 && harness.maxInFlight < 2; i++) {
          yield* Effect.yieldNow
        }
        expect(harness.maxInFlight).toBe(2)

        harness.setGate(undefined)
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(fA)
        yield* Fiber.join(fB)
      }),
    ),
  )

  it.live(
    "matches unoptimized full-history snapshotRange and summary output across randomized multi-turn sessions",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        harness.reset()
        const ssn = yield* SessionNs.Service
        const summary = yield* SessionSummary.Service

        let seed = 0x12345678
        const rand = () => {
          seed = (seed + 0x6d2b79f5) | 0
          let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296
        }

        for (let trial = 0; trial < 15; trial++) {
          const info = yield* ssn.create({})
          const turnCount = Math.floor(rand() * 5) // 0..4 main turns
          const userIDs: MessageID[] = []
          let clock = 10_000

          // Optionally interleave subagent turns before/between/after main turns.
          for (let t = 0; t < turnCount; t++) {
            if (rand() < 0.5) {
              yield* addTurn({
                sessionID: info.id,
                agentID: `sub-${t}`,
                steps: [{ start: `sub-s-${t}`, finish: `sub-f-${t}` }],
                timeBase: clock,
              })
              clock += 100
            }

            const stepCount = Math.floor(rand() * 3) + 1
            const steps = Array.from({ length: stepCount }, (_, s) => ({
              start: rand() < 0.7 ? (rand() < 0.15 ? "" : `m-${trial}-${t}-${s}-start`) : undefined,
              finish: rand() < 0.7 ? (rand() < 0.15 ? "" : `m-${trial}-${t}-${s}-finish`) : undefined,
            }))
            const uid = yield* addTurn({
              sessionID: info.id,
              agentID: "main",
              steps,
              timeBase: clock,
              title: t === 0 ? `keep-title-${trial}` : undefined,
            })
            userIDs.push(uid)
            clock += 100
          }

          if (rand() < 0.5) {
            yield* addTurn({
              sessionID: info.id,
              agentID: "sub-tail",
              steps: [{ start: "sub-tail-s", finish: "sub-tail-f" }],
              timeBase: clock,
            })
          }

          const allMain = yield* ssn.messages({ sessionID: info.id, agentID: "main" })
          const probeIDs = userIDs.length > 0 ? userIDs : [MessageID.ascending()]

          for (const targetID of probeIDs) {
            // Differential check: targeted SQLite query vs full-history reference.
            const fast = MessageV2.snapshotSummaryData({ sessionID: info.id, messageID: targetID })
            const refWhole = snapshotRange(allMain)
            const refTurn = allMain.filter(
              (m) => m.info.id === targetID || (m.info.role === "assistant" && m.info.parentID === targetID),
            )
            const refTarget = refTurn.find((m) => m.info.id === targetID)
            const refOwn = refTarget?.info.role === "user" ? snapshotRange(refTurn) : undefined

            expect(fast.hasMainMessages).toBe(allMain.length > 0)
            expect(fast.wholeRange).toEqual(refWhole)
            expect(fast.target?.id).toBe(refTarget?.info.role === "user" ? refTarget.info.id : undefined)
            expect(fast.ownRange).toEqual(refOwn)

            // End-to-end summarize check (including preserved existing summary.title).
            harness.reset()
            yield* summary.summarize({ sessionID: info.id, messageID: targetID })
            expect(harness.messagesCalls).toBe(0)

            if (allMain.length > 0) {
              const afterSession = yield* ssn.get(info.id)
              const expectedFiles = refWhole ? 1 : 0
              expect(afterSession.summary?.files).toBe(expectedFiles)

              if (refTarget?.info.role === "user") {
                const reloaded = MessageV2.get({ sessionID: info.id, messageID: targetID })
                expect(reloaded.info.role).toBe("user")
                if (reloaded.info.role === "user") {
                  if (refTarget.info.summary?.title) {
                    expect(reloaded.info.summary?.title).toBe(refTarget.info.summary.title)
                  }
                  expect(reloaded.info.summary?.diffs?.length ?? 0).toBe(refOwn ? 1 : 0)
                  if (refOwn) {
                    expect(reloaded.info.summary?.diffs?.[0]?.file).toBe(`${refOwn.from}->${refOwn.to}.ts`)
                  }
                }
              }
            }
          }
        }
      }),
    ),
  )
})

describe("SessionProcessor finish-step summarize coalescing", () => {
  let procInFlight = 0
  let procMaxInFlight = 0
  let procGate: Deferred.Deferred<void> | undefined
  let procFirstStarted: Deferred.Deferred<void> | undefined
  let procSecondDone: Deferred.Deferred<void> | undefined
  const procSummarizeCalls: Array<{ sessionID: SessionID; messageID: MessageID }> = []

  const spySummaryLayer = Layer.succeed(
    SessionSummary.Service,
    SessionSummary.Service.of({
      summarize: (input) =>
        Effect.gen(function* () {
          procInFlight++
          if (procInFlight > procMaxInFlight) procMaxInFlight = procInFlight
          procSummarizeCalls.push(input)
          if (procFirstStarted) yield* Deferred.succeed(procFirstStarted, undefined)
          const g = procGate
          if (g) yield* Deferred.await(g)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              procInFlight--
              if (procSummarizeCalls.length >= 2 && procSecondDone) {
                Deferred.doneUnsafe(procSecondDone, Effect.void)
              }
            }),
          ),
        ),
      diff: () => Effect.succeed([]),
      computeDiff: () => Effect.succeed([]),
      recordSessionDiff: () => Effect.succeed([]),
    }),
  )

  const snapshotNoop = Layer.succeed(
    Snapshot.Service,
    Snapshot.Service.of({
      init: () => Effect.void,
      cleanup: () => Effect.void,
      track: () => Effect.succeed(undefined),
      patch: () => Effect.succeed({ hash: "", files: [] }),
      restore: () => Effect.void,
      revert: () => Effect.void,
      diff: () => Effect.succeed(""),
      diffFull: () => Effect.succeed([]),
    }),
  )

  const procDeps = Layer.mergeAll(
    SessionNs.defaultLayer,
    Config.defaultLayer,
    AgentSvc.defaultLayer,
    LLM.defaultLayer,
    Permission.defaultLayer,
    Plugin.defaultLayer,
    SessionStatus.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    snapshotNoop,
  ).pipe(Layer.provideMerge(Bus.layer))

  const procEnv = Layer.mergeAll(
    procDeps,
    SessionProcessor.layer.pipe(Layer.provide(spySummaryLayer), Layer.provide(procDeps)),
  )

  const itProc = testEffect(procEnv)

  const testModel = {
    id: ref.modelID,
    providerID: ref.providerID,
    api: { id: "test-model", url: "http://localhost:1/v1", npm: "@ai-sdk/openai-compatible" },
    name: "Test Model",
    capabilities: {
      temperature: false,
      reasoning: false,
      attachment: false,
      toolcall: true,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 100_000, output: 10_000 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2025-01-01",
  } as Provider.Model

  itProc.live(
    "coalesces rapid finish-step ticks into a single active pass plus one latest-wins trailing pass",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        procInFlight = 0
        procMaxInFlight = 0
        procSummarizeCalls.length = 0
        procGate = yield* Deferred.make<void>()
        procFirstStarted = yield* Deferred.make<void>()
        procSecondDone = yield* Deferred.make<void>()

        const ssn = yield* SessionNs.Service
        const processor = yield* SessionProcessor.Service
        const info = yield* ssn.create({})

        const runReplayForParent = (parentID: MessageID) =>
          Effect.gen(function* () {
            const assistantMessage: MessageV2.Assistant = {
              id: MessageID.ascending(),
              sessionID: info.id,
              role: "assistant",
              agentID: "main",
              agent: "build",
              mode: "primary",
              modelID: ref.modelID,
              providerID: ref.providerID,
              parentID,
              time: { created: Date.now() },
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              path: { cwd: "/", root: "/" },
              cost: 0,
            }
            yield* ssn.updateMessage(assistantMessage)
            const handle = yield* processor.create({
              assistantMessage,
              sessionID: info.id,
              model: testModel,
            })
            yield* handle.replay({
              text: "ok",
              toolCalls: [],
              finishReason: "stop",
              tools: {},
              messages: [],
            })
          })

        const u1 = MessageID.ascending()
        const u2 = MessageID.ascending()
        const u3 = MessageID.ascending()
        const u4 = MessageID.ascending()

        // Step 1 triggers summarize(u1) and blocks on procGate.
        yield* runReplayForParent(u1)
        yield* Deferred.await(procFirstStarted)

        // Rapid subsequent finish-step ticks arrive while summarize(u1) is still running.
        yield* runReplayForParent(u2)
        yield* runReplayForParent(u3)
        yield* runReplayForParent(u4)

        // Release gate: only ONE trailing pass (for latest u4) should run.
        const gate = procGate
        procGate = undefined
        yield* Deferred.succeed(gate, undefined)
        yield* Deferred.await(procSecondDone).pipe(Effect.timeout("5 seconds"))
        yield* Effect.yieldNow

        expect(procMaxInFlight).toBe(1)
        expect(procSummarizeCalls).toEqual([
          { sessionID: info.id, messageID: u1 },
          { sessionID: info.id, messageID: u4 },
        ])
      }),
    ),
  )
})
