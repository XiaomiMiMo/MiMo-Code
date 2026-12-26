import { describe, expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import type { Provider } from "../../src/provider"
import { Database, NotFoundError, Storage, and, asc, eq, inArray, sql } from "../../src/storage"
import { Snapshot } from "../../src/snapshot"
import { Session as SessionNs } from "../../src/session"
import { LLM } from "../../src/session/llm"
import { SessionProcessor } from "../../src/session/processor"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary, snapshotRange } from "../../src/session/summary"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageTable, PartTable } from "../../src/session/session.sql"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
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
  let onDiffFull:
    | ((callIndex: number, from: string, to: string) => Effect.Effect<void>)
    | undefined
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
          const callIndex = diffCalls.length
          diffCalls.push({ from, to, patches: options?.patches })
          if (firstStarted) yield* Deferred.succeed(firstStarted, undefined)
          if (onDiffFull) yield* onDiffFull(callIndex, from, to)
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
      onDiffFull = undefined
      diffCalls.length = 0
    },
    setGate(d: Deferred.Deferred<void> | undefined) {
      gate = d
    },
    setFirstStarted(d: Deferred.Deferred<void> | undefined) {
      firstStarted = d
    },
    setOnDiffFull(fn: ((callIndex: number, from: string, to: string) => Effect.Effect<void>) | undefined) {
      onDiffFull = fn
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

  it.live(
    "throws NotFoundError for missing sessions in snapshotSummaryData and summarize",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        harness.reset()
        const summary = yield* SessionSummary.Service
        const missingSessionID = SessionID.make("ses_missing_summary_check")
        const missingMessageID = MessageID.ascending()

        expect(() =>
          MessageV2.snapshotSummaryData({ sessionID: missingSessionID, messageID: missingMessageID }),
        ).toThrow(NotFoundError)

        const exit = yield* Effect.exit(
          summary.summarize({ sessionID: missingSessionID, messageID: missingMessageID }),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(NotFoundError)
        }
      }),
    ),
  )

  it.live(
    "propagates failures/defects to all waiters coalesced into the failing generation",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        harness.reset()
        const ssn = yield* SessionNs.Service
        const summary = yield* SessionSummary.Service
        const info = yield* ssn.create({})

        const user1 = yield* addTurn({
          sessionID: info.id,
          steps: [{ start: "e1-a", finish: "e1-b" }],
          timeBase: 1_000,
        })

        const gate1 = yield* Deferred.make<void>()
        const firstStarted = yield* Deferred.make<void>()
        const boom = new Error("snapshot diff boom")
        let failPass2 = true

        harness.setOnDiffFull((callIndex) =>
          Effect.gen(function* () {
            if (callIndex === 0) {
              yield* Deferred.succeed(firstStarted, undefined)
              yield* Deferred.await(gate1)
            } else if (callIndex === 1 && failPass2) {
              return yield* Effect.die(boom)
            }
          }),
        )

        const f1 = yield* Effect.forkChild(summary.summarize({ sessionID: info.id, messageID: user1 }))
        yield* Deferred.await(firstStarted)

        const user2 = yield* addTurn({
          sessionID: info.id,
          steps: [{ start: "e2-a", finish: "e2-b" }],
          timeBase: 2_000,
        })
        const user3 = yield* addTurn({
          sessionID: info.id,
          steps: [{ start: "e3-a", finish: "e3-b" }],
          timeBase: 3_000,
        })

        const f2 = yield* Effect.forkChild(summary.summarize({ sessionID: info.id, messageID: user2 }))
        const f3 = yield* Effect.forkChild(summary.summarize({ sessionID: info.id, messageID: user3 }))
        yield* Effect.yieldNow
        yield* Effect.yieldNow

        yield* Deferred.succeed(gate1, undefined)

        const [e1, e2, e3] = yield* Effect.all([Fiber.await(f1), Fiber.await(f2), Fiber.await(f3)])
        expect(Exit.isSuccess(e1)).toBe(true)
        // Both coalesced waiters MUST observe the failure, never false success.
        expect(Exit.isFailure(e2)).toBe(true)
        expect(Exit.isFailure(e3)).toBe(true)
        if (Exit.isFailure(e2)) expect(Cause.squash(e2.cause)).toBe(boom)
        if (Exit.isFailure(e3)) expect(Cause.squash(e3.cause)).toBe(boom)

        // Subsequent fresh summarize must succeed cleanly (no leaked inflight state).
        failPass2 = false
        harness.setOnDiffFull(undefined)
        yield* summary.summarize({ sessionID: info.id, messageID: user3 })
        const reloaded = MessageV2.get({ sessionID: info.id, messageID: user3 })
        expect(reloaded.info.role === "user" ? reloaded.info.summary?.diffs?.[0]?.file : undefined).toBe("e3-a->e3-b.ts")
      }),
    ),
  )

  it.live(
    "completes pending work via surviving waiter when claiming fiber is interrupted mid-pass",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        harness.reset()
        const ssn = yield* SessionNs.Service
        const summary = yield* SessionSummary.Service
        const info = yield* ssn.create({})

        const user1 = yield* addTurn({
          sessionID: info.id,
          steps: [{ start: "i1-a", finish: "i1-b" }],
          timeBase: 1_000,
        })

        const gate1 = yield* Deferred.make<void>()
        const pass1Started = yield* Deferred.make<void>()
        const gate2 = yield* Deferred.make<void>()
        const pass2Started = yield* Deferred.make<void>()

        harness.setOnDiffFull((callIndex) =>
          Effect.gen(function* () {
            if (callIndex === 0) {
              yield* Deferred.succeed(pass1Started, undefined)
              yield* Deferred.await(gate1)
            } else if (callIndex === 1) {
              yield* Deferred.succeed(pass2Started, undefined)
              yield* Deferred.await(gate2)
            }
          }),
        )

        const f1 = yield* Effect.forkChild(summary.summarize({ sessionID: info.id, messageID: user1 }))
        yield* Deferred.await(pass1Started)

        const user2 = yield* addTurn({
          sessionID: info.id,
          steps: [{ start: "i2-a", finish: "i2-b" }],
          timeBase: 2_000,
        })
        const user3 = yield* addTurn({
          sessionID: info.id,
          steps: [{ start: "i3-a", finish: "i3-b" }],
          timeBase: 3_000,
        })

        const f2 = yield* Effect.forkChild(summary.summarize({ sessionID: info.id, messageID: user2 }))
        const f3 = yield* Effect.forkChild(summary.summarize({ sessionID: info.id, messageID: user3 }))
        yield* Effect.yieldNow
        yield* Effect.yieldNow

        // Release Pass 1 so f2 claims Pass 2 (with latest-wins messageID = user3).
        yield* Deferred.succeed(gate1, undefined)
        yield* Fiber.join(f1)
        yield* Deferred.await(pass2Started)

        // Interrupt f2 (the claiming fiber of Pass 2) while f3 is still waiting!
        yield* Fiber.interrupt(f2)
        // Surviving waiter f3 must claim a replacement pass with restored pendingMessageID (user3).
        yield* Fiber.join(f3).pipe(Effect.timeout("5 seconds"))

        const reloaded = MessageV2.get({ sessionID: info.id, messageID: user3 })
        expect(reloaded.info.role === "user" ? reloaded.info.summary?.diffs?.[0]?.file : undefined).toBe("i3-a->i3-b.ts")

        // Verify inflight is clean by running a fresh pass afterwards.
        harness.setOnDiffFull(undefined)
        const user4 = yield* addTurn({
          sessionID: info.id,
          steps: [{ start: "i4-a", finish: "i4-b" }],
          timeBase: 4_000,
        })
        yield* summary.summarize({ sessionID: info.id, messageID: user4 })
        const reloaded4 = MessageV2.get({ sessionID: info.id, messageID: user4 })
        expect(reloaded4.info.role === "user" ? reloaded4.info.summary?.diffs?.[0]?.file : undefined).toBe("i4-a->i4-b.ts")
        expect(harness.maxInFlight).toBe(1)
      }),
    ),
  )

  it.live(
    "cleans up waiter count and inflight slot when a waiting fiber is interrupted",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        harness.reset()
        const ssn = yield* SessionNs.Service
        const summary = yield* SessionSummary.Service
        const info = yield* ssn.create({})

        const user1 = yield* addTurn({
          sessionID: info.id,
          steps: [{ start: "w1-a", finish: "w1-b" }],
          timeBase: 1_000,
        })
        const user2 = yield* addTurn({
          sessionID: info.id,
          steps: [{ start: "w2-a", finish: "w2-b" }],
          timeBase: 2_000,
        })

        const gate = yield* Deferred.make<void>()
        const started = yield* Deferred.make<void>()
        harness.setGate(gate)
        harness.setFirstStarted(started)

        const f1 = yield* Effect.forkChild(summary.summarize({ sessionID: info.id, messageID: user1 }))
        yield* Deferred.await(started)

        // Queue waiter f2, then interrupt it while Pass 1 is still in flight.
        const f2 = yield* Effect.forkChild(summary.summarize({ sessionID: info.id, messageID: user2 }))
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        yield* Fiber.interrupt(f2)

        harness.setGate(undefined)
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(f1)

        // Only Pass 1 ran (user1 whole + user1 own = 2 diff calls); no orphan trailing pass.
        expect(harness.diffCalls.length).toBe(2)

        // Subsequent summarize runs cleanly as a new pass.
        yield* summary.summarize({ sessionID: info.id, messageID: user2 })
        const reloaded2 = MessageV2.get({ sessionID: info.id, messageID: user2 })
        expect(reloaded2.info.role === "user" ? reloaded2.info.summary?.diffs?.[0]?.file : undefined).toBe("w2-a->w2-b.ts")
      }),
    ),
  )

  it.live(
    "preserves mutual exclusion and never deadlocks under randomized concurrency and interruptions",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        harness.reset()
        const ssn = yield* SessionNs.Service
        const summary = yield* SessionSummary.Service
        const info = yield* ssn.create({})

        const users: MessageID[] = []
        for (let i = 0; i < 4; i++) {
          users.push(
            yield* addTurn({
              sessionID: info.id,
              steps: [{ start: `r${i}-s`, finish: `r${i}-f` }],
              timeBase: 1_000 + i * 100,
            }),
          )
        }

        let seed = 0x9e3779b9
        const rand = () => {
          seed = (seed + 0x6d2b79f5) | 0
          let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296
        }

        harness.setOnDiffFull(() =>
          Effect.gen(function* () {
            yield* Effect.yieldNow
            yield* Effect.sleep("1 millis")
          }),
        )

        for (let wave = 0; wave < 6; wave++) {
          const fibers: Fiber.Fiber<void>[] = []
          const interrupted = new Set<number>()
          for (let i = 0; i < 6; i++) {
            const msgID = users[Math.floor(rand() * users.length)]!
            fibers.push(yield* Effect.forkChild(summary.summarize({ sessionID: info.id, messageID: msgID })))
            if (rand() < 0.35) yield* Effect.yieldNow
          }
          // Interrupt a random subset of fibers mid-flight (both claimers and waiters).
          for (let i = 0; i < fibers.length; i++) {
            if (rand() < 0.4) {
              interrupted.add(i)
              yield* Fiber.interrupt(fibers[i]!)
            }
          }
          // Every non-interrupted fiber MUST finish without hanging or failing.
          for (let i = 0; i < fibers.length; i++) {
            if (interrupted.has(i)) continue
            yield* Fiber.join(fibers[i]!).pipe(Effect.timeout("5 seconds"))
          }
        }

        expect(harness.maxInFlight).toBe(1)
        harness.setOnDiffFull(undefined)
        yield* summary.summarize({ sessionID: info.id, messageID: users[3]! })
        const reloaded = MessageV2.get({ sessionID: info.id, messageID: users[3]! })
        expect(reloaded.info.role === "user" ? reloaded.info.summary?.diffs?.[0]?.file : undefined).toBe("r3-s->r3-f.ts")
      }),
    ),
  )

  it.live(
    "uses indexed point lookups for ownRange and avoids TEMP B-TREE for wholeRange on 2000-message sessions without ANALYZE",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const info = yield* ssn.create({})

        const count = 2_000
        let lastUserID!: MessageID
        let lastAsstID!: MessageID

        Database.use((db) => {
          const now = Date.now()
          const msgRows: Array<typeof MessageTable.$inferInsert> = []
          const partRows: Array<typeof PartTable.$inferInsert> = []
          for (let i = 1; i <= count; i++) {
            const isUser = i % 2 === 1
            const id = MessageID.ascending()
            if (isUser) {
              lastUserID = id
              const userInfo: Omit<MessageV2.User, "id" | "sessionID"> = {
                role: "user",
                agentID: "main",
                agent: "build",
                model: ref,
                time: { created: now + i * 10 },
              }
              const textPart: Omit<MessageV2.TextPart, "id" | "sessionID" | "messageID"> = {
                type: "text",
                text: "u",
              }
              msgRows.push({
                id,
                session_id: info.id,
                agent_id: "main",
                time_created: now + i * 10,
                time_updated: now + i * 10,
                data: userInfo,
              })
              partRows.push({
                id: PartID.ascending(),
                message_id: id,
                session_id: info.id,
                time_created: now + i * 10,
                time_updated: now + i * 10,
                data: textPart,
              })
            } else {
              lastAsstID = id
              const asstInfo: Omit<MessageV2.Assistant, "id" | "sessionID"> = {
                role: "assistant",
                agentID: "main",
                agent: "build",
                mode: "primary",
                modelID: ref.modelID,
                providerID: ref.providerID,
                parentID: lastUserID,
                time: { created: now + i * 10, completed: now + i * 10 + 1 },
                finish: "end_turn",
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                path: { cwd: "/", root: "/" },
                cost: 0,
              }
              msgRows.push({
                id,
                session_id: info.id,
                agent_id: "main",
                time_created: now + i * 10,
                time_updated: now + i * 10,
                data: asstInfo,
              })
              if (i === 2) {
                const startPart: Omit<MessageV2.StepStartPart, "id" | "sessionID" | "messageID"> = {
                  type: "step-start",
                  snapshot: "snap-first",
                }
                partRows.push({
                  id: PartID.ascending(),
                  message_id: id,
                  session_id: info.id,
                  time_created: now + i * 10,
                  time_updated: now + i * 10,
                  data: startPart,
                })
              } else if (i === count) {
                const startPart: Omit<MessageV2.StepStartPart, "id" | "sessionID" | "messageID"> = {
                  type: "step-start",
                  snapshot: "snap-last-start",
                }
                const finishPart: Omit<MessageV2.StepFinishPart, "id" | "sessionID" | "messageID"> = {
                  type: "step-finish",
                  reason: "stop",
                  cost: 0,
                  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
                  snapshot: "snap-last-finish",
                }
                partRows.push({
                  id: PartID.ascending(),
                  message_id: id,
                  session_id: info.id,
                  time_created: now + i * 10,
                  time_updated: now + i * 10,
                  data: startPart,
                })
                partRows.push({
                  id: PartID.ascending(),
                  message_id: id,
                  session_id: info.id,
                  time_created: now + i * 10,
                  time_updated: now + i * 10,
                  data: finishPart,
                })
              } else {
                const textPart: Omit<MessageV2.TextPart, "id" | "sessionID" | "messageID"> = {
                  type: "text",
                  text: "a",
                }
                partRows.push({
                  id: PartID.ascending(),
                  message_id: id,
                  session_id: info.id,
                  time_created: now + i * 10,
                  time_updated: now + i * 10,
                  data: textPart,
                })
              }
            }
          }
          for (let i = 0; i < msgRows.length; i += 200) {
            db.insert(MessageTable).values(msgRows.slice(i, i + 200)).run()
          }
          for (let i = 0; i < partRows.length; i += 200) {
            db.insert(PartTable).values(partRows.slice(i, i + 200)).run()
          }

          // Verify SQLite query plans without ANALYZE (no sqlite_stat1).
          const snapshotExpr = sql<string | null>`json_extract(${PartTable.data}, '$.snapshot')`
          const snapshotPartCond = and(
            sql`json_extract(${PartTable.data}, '$.type') = ${"step-start"}`,
            sql`typeof(${snapshotExpr}) = 'text' AND ${snapshotExpr} != ''`,
          )
          const ownSQL = db
            .select({ snapshot: snapshotExpr })
            .from(PartTable)
            .innerJoin(MessageTable, eq(MessageTable.id, PartTable.message_id))
            .where(
              and(
                inArray(PartTable.message_id, [lastUserID, lastAsstID]),
                eq(MessageTable.session_id, info.id),
                eq(MessageTable.agent_id, "main"),
                snapshotPartCond,
              ),
            )
            .orderBy(sql`+${MessageTable.time_created} ASC`, sql`+${MessageTable.id} ASC`, asc(PartTable.id))
            .limit(1)
            .toSQL()
          const rawClient = (db as unknown as {
            $client: { prepare: (q: string) => { all: (...params: unknown[]) => Array<{ detail: string }> } }
          }).$client
          const ownPlan = rawClient.prepare(`EXPLAIN QUERY PLAN ${ownSQL.sql}`).all(...ownSQL.params)
          const ownDetails = ownPlan.map((r) => r.detail).join(" | ")
          expect(ownDetails).not.toContain("message_session_time_created_id_idx")
          expect(ownDetails).toContain("id=?")

          const wholeSQL = db
            .select({ id: MessageTable.id })
            .from(MessageTable)
            .where(
              and(
                eq(MessageTable.session_id, info.id),
                eq(MessageTable.agent_id, "main"),
                sql`EXISTS (SELECT 1 FROM ${PartTable} WHERE ${PartTable.message_id} = ${MessageTable.id} AND ${snapshotPartCond})`,
              ),
            )
            .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
            .limit(1)
            .toSQL()
          const wholePlan = rawClient.prepare(`EXPLAIN QUERY PLAN ${wholeSQL.sql}`).all(...wholeSQL.params)
          const wholeDetails = wholePlan.map((r) => r.detail).join(" | ")
          expect(wholeDetails).not.toContain("TEMP B-TREE")
        })

        const result = MessageV2.snapshotSummaryData({ sessionID: info.id, messageID: lastUserID })
        expect(result.hasMainMessages).toBe(true)
        expect(result.wholeRange).toEqual({ from: "snap-first", to: "snap-last-finish" })
        expect(result.target?.id).toBe(lastUserID)
        expect(result.ownRange).toEqual({ from: "snap-last-start", to: "snap-last-finish" })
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

  itProc.live(
    "ignores subagent finish-step ticks so subagents never clobber pending main-agent messageID",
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

        const runReplay = (parentID: MessageID, agentID: string) =>
          Effect.gen(function* () {
            const assistantMessage: MessageV2.Assistant = {
              id: MessageID.ascending(),
              sessionID: info.id,
              role: "assistant",
              agentID,
              agent: agentID === "main" ? "build" : "explore",
              mode: agentID === "main" ? "primary" : "default",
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

        const mainU1 = MessageID.ascending()
        const mainU2 = MessageID.ascending()
        const subParent = MessageID.ascending()

        // Main step 1 triggers summarize(mainU1) and blocks on procGate.
        yield* runReplay(mainU1, "main")
        yield* Deferred.await(procFirstStarted)

        // Main step 2 queues mainU2, then a concurrent subagent finishes a step on the same session.
        yield* runReplay(mainU2, "main")
        yield* runReplay(subParent, "subagent-explore-1")

        // Release gate: trailing pass MUST still run for mainU2, never clobbered by subParent.
        const gate = procGate
        procGate = undefined
        yield* Deferred.succeed(gate, undefined)
        yield* Deferred.await(procSecondDone).pipe(Effect.timeout("5 seconds"))
        yield* Effect.yieldNow

        expect(procMaxInFlight).toBe(1)
        expect(procSummarizeCalls).toEqual([
          { sessionID: info.id, messageID: mainU1 },
          { sessionID: info.id, messageID: mainU2 },
        ])

        // Even when idle, a standalone subagent finish-step must NOT schedule summarize.
        yield* runReplay(subParent, "subagent-explore-2")
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        expect(procSummarizeCalls).toHaveLength(2)
      }),
    ),
  )

  itProc.live(
    "schedules a new pass cleanly after a previous pass finishes without losing trailing updates",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        procInFlight = 0
        procMaxInFlight = 0
        procSummarizeCalls.length = 0
        procGate = undefined
        procFirstStarted = undefined
        procSecondDone = yield* Deferred.make<void>()

        const ssn = yield* SessionNs.Service
        const processor = yield* SessionProcessor.Service
        const info = yield* ssn.create({})

        const runMainReplay = (parentID: MessageID) =>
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

        // Fire first pass, wait for it to finish, then immediately fire a second pass.
        yield* runMainReplay(u1)
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        yield* runMainReplay(u2)
        yield* Deferred.await(procSecondDone).pipe(Effect.timeout("5 seconds"))

        expect(procSummarizeCalls).toEqual([
          { sessionID: info.id, messageID: u1 },
          { sessionID: info.id, messageID: u2 },
        ])
      }),
    ),
  )
})
