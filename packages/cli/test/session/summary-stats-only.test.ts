import { beforeEach, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Bus } from "../../src/bus"
import { Storage } from "../../src/storage"
import { Snapshot } from "../../src/snapshot"
import { Session as SessionNs } from "../../src/session"
import { SessionSummary } from "../../src/session/summary"
import { MessageID, PartID, type SessionID } from "../../src/session/schema"
import { ProviderID, ModelID } from "../../src/provider/schema"
import { Log } from "../../src/util"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"

void Log.init({ print: false })

const ref = { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model") }

// Every diffFull call is recorded with its `patches` option. Stats-only calls get an
// empty patch; patch calls get the patch text, or nothing once `pruned` is set
// (the snapshot objects are gone).
const calls: Array<boolean | undefined> = []
let pruned = false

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
    diffFull: (_from, _to, options) =>
      Effect.sync(() => {
        calls.push(options?.patches)
        if (options?.patches !== false && pruned) return []
        return [
          {
            file: "src/example.ts",
            patch: options?.patches === false ? "" : "--- src/example.ts\n+++ src/example.ts\n@@ -1 +1 @@\n-a\n+b\n",
            additions: 1,
            deletions: 1,
            status: "modified" as const,
          },
        ]
      }),
  }),
)

// One bus instance shared by the test and SessionSummary, so published events are observable.
const env = Layer.mergeAll(
  SessionNs.defaultLayer,
  Storage.defaultLayer,
  CrossSpawnSpawner.defaultLayer,
  SessionSummary.layer.pipe(
    Layer.provide(SessionNs.defaultLayer),
    Layer.provide(snapshotStub),
    Layer.provide(Storage.defaultLayer),
  ),
).pipe(Layer.provideMerge(Bus.layer))

const it = testEffect(env)

/** One main-agent turn with a step-start / step-finish snapshot pair. */
const seedTurn = Effect.fn("seedTurn")(function* (sessionID: SessionID) {
  const ssn = yield* SessionNs.Service
  const userID = MessageID.ascending()
  yield* ssn.updateMessage({
    id: userID,
    role: "user" as const,
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  const asstID = MessageID.ascending()
  yield* ssn.updateMessage({
    id: asstID,
    role: "assistant" as const,
    sessionID,
    agentID: "main",
    agent: "build",
    mode: "primary",
    modelID: ref.modelID,
    providerID: ref.providerID,
    parentID: userID,
    time: { created: Date.now() + 1, completed: Date.now() + 2 },
    finish: "end_turn",
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    path: { cwd: "/", root: "/" },
    cost: 0,
  })
  yield* ssn.updatePart({ id: PartID.ascending(), messageID: asstID, sessionID, type: "step-start", snapshot: "snap-from" })
  yield* ssn.updatePart({
    id: PartID.ascending(),
    messageID: asstID,
    sessionID,
    type: "step-finish",
    reason: "stop",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    snapshot: "snap-to",
  })
  return userID
})

describe("SessionSummary stats-only summaries", () => {
  beforeEach(() => {
    calls.length = 0
    pruned = false
  })

  it.live(
    "summarize stores stats without patches",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const info = yield* ssn.create({})
        const userID = yield* seedTurn(info.id)

        const events: Snapshot.FileDiff[][] = []
        const { promise: delivered, resolve } = Promise.withResolvers<void>()
        const off = yield* (yield* Bus.Service).subscribeCallback(SessionNs.Event.Diff, (event) => {
          if (event.properties.sessionID !== info.id) return
          events.push(event.properties.diff)
          resolve()
        })
        yield* (yield* SessionSummary.Service).summarize({ sessionID: info.id, messageID: userID })
        // Bus callbacks run asynchronously after publish.
        yield* Effect.promise(() => delivered).pipe(Effect.timeout("2 seconds"), Effect.ignore)
        off()

        // A single turn spans the same snapshot pair as the session: one stats-only diff, reused.
        expect(calls).toEqual([false])
        expect(events).toEqual([[{ file: "src/example.ts", patch: "", additions: 1, deletions: 1, status: "modified" }]])
        const user = (yield* ssn.messages({ sessionID: info.id, agentID: "main" })).find((m) => m.info.id === userID)
        const diffs = user?.info.role === "user" ? user.info.summary?.diffs : undefined
        expect(diffs).toEqual([{ file: "src/example.ts", patch: "", additions: 1, deletions: 1, status: "modified" }])
        // Stats and the snapshot pair they came from live in one record.
        const storage = yield* Storage.Service
        const stored = yield* storage.read<SessionNs.DiffRecord>(["session_diff_record", info.id])
        expect(stored.diffs.map((d) => d.patch)).toEqual([""])
        expect(stored.range).toEqual({ from: "snap-from", to: "snap-to" })
        // Older engines sharing the storage directory still read a bare FileDiff[] here.
        const legacy = yield* storage.read<unknown>(["session_diff", info.id])
        expect(legacy).toEqual(stored.diffs)
        const session = yield* ssn.get(info.id)
        expect(session.summary).toMatchObject({ additions: 1, deletions: 1, files: 1 })
      }),
    ),
  )

  it.live(
    "diff computes patches on request for messages and the session",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const info = yield* ssn.create({})
        const userID = yield* seedTurn(info.id)
        const summary = yield* SessionSummary.Service
        yield* summary.summarize({ sessionID: info.id, messageID: userID })
        calls.length = 0

        // Default: the stored stats, without touching snapshots.
        const stats = { file: "src/example.ts", patch: "", additions: 1, deletions: 1, status: "modified" as const }
        expect(yield* summary.diff({ sessionID: info.id, messageID: userID })).toEqual([stats])
        expect(yield* summary.diff({ sessionID: info.id })).toEqual([stats])
        expect(calls).toEqual([])

        const byMessage = yield* summary.diff({ sessionID: info.id, messageID: userID, patches: true })
        const bySession = yield* summary.diff({ sessionID: info.id, patches: true })

        expect(calls).toEqual([undefined, undefined])
        expect(byMessage[0]?.patch).toContain("+b")
        expect(bySession[0]?.patch).toContain("+b")
      }),
    ),
  )

  it.live(
    "diff falls back to stored stats when snapshots are pruned",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const info = yield* ssn.create({})
        const userID = yield* seedTurn(info.id)
        const summary = yield* SessionSummary.Service
        yield* summary.summarize({ sessionID: info.id, messageID: userID })
        pruned = true

        const byMessage = yield* summary.diff({ sessionID: info.id, messageID: userID, patches: true })
        const bySession = yield* summary.diff({ sessionID: info.id, patches: true })

        expect(byMessage).toEqual([{ file: "src/example.ts", patch: "", additions: 1, deletions: 1, status: "modified" }])
        expect(bySession).toEqual([{ file: "src/example.ts", patch: "", additions: 1, deletions: 1, status: "modified" }])
      }),
    ),
  )

  it.live(
    "diff reads the legacy bare-array session_diff",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const storage = yield* Storage.Service
        const summary = yield* SessionSummary.Service
        const info = yield* ssn.create({})
        yield* seedTurn(info.id)
        const patched = { file: "src/legacy.ts", patch: "--- a\n+++ b\n", additions: 1, deletions: 0 }
        const statsOnly = { file: "src/legacy.ts", patch: "", additions: 1, deletions: 0 }

        // Legacy record with patches: stats by default, the stored patch on request, no recompute.
        yield* storage.write(["session_diff", info.id], [patched])
        expect(yield* summary.diff({ sessionID: info.id })).toEqual([statsOnly])
        expect(yield* summary.diff({ sessionID: info.id, patches: true })).toEqual([patched])
        // Legacy stats without a recorded range: no recompute over the whole session.
        yield* storage.write(["session_diff", info.id], [statsOnly])
        expect(yield* summary.diff({ sessionID: info.id, patches: true })).toEqual([statsOnly])
        expect(calls).toEqual([])
        expect(yield* ssn.diff(info.id)).toEqual([statsOnly])
      }),
    ),
  )

  it.live(
    "binary-only changes do not trigger a patch recompute",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const info = yield* ssn.create({})
        const userID = yield* seedTurn(info.id)
        const binary = { file: "assets/logo.png", patch: "", additions: 0, deletions: 0, status: "modified" as const }
        const user = (yield* ssn.messages({ sessionID: info.id, agentID: "main" })).find((m) => m.info.id === userID)
        if (user?.info.role !== "user") throw new Error("expected user message")
        yield* ssn.updateMessage({ ...user.info, summary: { diffs: [binary] } })

        expect(yield* (yield* SessionSummary.Service).diff({ sessionID: info.id, messageID: userID, patches: true })).toEqual([
          binary,
        ])
        expect(calls).toEqual([])
      }),
    ),
  )

  it.live(
    "an older engine writing session_diff after the record wins over the stale record",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const storage = yield* Storage.Service
        const summary = yield* SessionSummary.Service
        const info = yield* ssn.create({})
        const userID = yield* seedTurn(info.id)
        yield* summary.summarize({ sessionID: info.id, messageID: userID })
        calls.length = 0

        // An older engine later writes only the bare array, patches included.
        const older = { file: "src/later.ts", patch: "--- a\n+++ b\n", additions: 2, deletions: 0 }
        yield* storage.write(["session_diff", info.id], [older])

        expect(yield* summary.diff({ sessionID: info.id })).toEqual([{ ...older, patch: "" }])
        expect(yield* summary.diff({ sessionID: info.id, patches: true })).toEqual([older])
        expect(calls).toEqual([])
        expect(yield* ssn.diff(info.id)).toEqual([{ ...older, patch: "" }])
      }),
    ),
  )

  it.live(
    "removing a session deletes its diff files",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const storage = yield* Storage.Service
        const info = yield* ssn.create({})
        const userID = yield* seedTurn(info.id)
        yield* (yield* SessionSummary.Service).summarize({ sessionID: info.id, messageID: userID })

        yield* storage.write(["session_diff_cache", info.id], { diffs: [] })
        yield* ssn.remove(info.id)

        for (const key of ["session_diff", "session_diff_record", "session_diff_cache"]) {
          const left = yield* storage.read<unknown>([key, info.id]).pipe(Effect.option)
          expect(left._tag).toBe("None")
        }
      }),
    ),
  )

  it.live(
    "legacy patched session_diff with quoted path caches only stats and leaves session_diff untouched",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const storage = yield* Storage.Service
        const summary = yield* SessionSummary.Service
        const info = yield* ssn.create({})
        const legacy = [{ file: '"src/a\\303\\251.ts"', patch: "--- a\n+++ b\n", additions: 1, deletions: 0 }]
        yield* storage.write(["session_diff", info.id], legacy)

        expect(yield* summary.diff({ sessionID: info.id })).toEqual([
          { file: "src/aé.ts", patch: "", additions: 1, deletions: 0 },
        ])
        expect(yield* summary.diff({ sessionID: info.id, patches: true })).toEqual([
          { file: "src/aé.ts", patch: "--- a\n+++ b\n", additions: 1, deletions: 0 },
        ])
        const rec = yield* storage.read<unknown>(["session_diff_record", info.id]).pipe(Effect.option)
        expect(rec._tag).toBe("None")
        const cache = yield* storage.read<SessionNs.DiffRecord>(["session_diff_cache", info.id])
        expect(cache.diffs.map((d) => d.patch)).toEqual([""])
        expect(cache.legacyPatched).toBe(true)
        expect(cache.range).toBeUndefined()
        expect(yield* storage.read<unknown>(["session_diff", info.id])).toEqual(legacy)
      }),
    ),
  )

  it.live(
    "concurrent readDiffRecord never clobbers a newer writeDiffRecord range",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const storage = yield* Storage.Service
        const summary = yield* SessionSummary.Service
        const info = yield* ssn.create({})
        const stats = [{ file: "src/example.ts", patch: "", additions: 1, deletions: 1, status: "modified" as const }]

        // Path A: writeDiffRecord completes after readDiffRecord sees no session_diff_record
        // and before it stats session_diff.
        let pathAInjected = false
        const racingPathA: Storage.Interface = {
          ...storage,
          read: <T>(key: string[]) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit(storage.read<T>(key))
              if (!pathAInjected && key[0] === "session_diff_record") {
                pathAInjected = true
                yield* SessionNs.writeDiffRecord(storage, info.id, {
                  diffs: stats,
                  range: { from: "snap-a1", to: "snap-a2" },
                })
              }
              return yield* exit
            }),
        }
        yield* SessionNs.readDiffRecord(racingPathA, info.id)
        const afterA = yield* summary.diff({ sessionID: info.id, patches: true })
        expect(calls).toEqual([undefined])
        expect(afterA[0]?.patch).toContain("+b")

        // Path B: legacy patched file is being cached when a concurrent writeDiffRecord finishes
        // right before session_diff_cache is written.
        calls.length = 0
        const info2 = yield* ssn.create({})
        yield* storage.write(["session_diff", info2.id], [
          { file: "src/old.ts", patch: "--- old\n+++ old\n", additions: 1, deletions: 0 },
        ])
        let pathBInjected = false
        const racingPathB: Storage.Interface = {
          ...storage,
          write: (key, content) =>
            Effect.gen(function* () {
              if (!pathBInjected && key[0] === "session_diff_cache") {
                pathBInjected = true
                yield* SessionNs.writeDiffRecord(storage, info2.id, {
                  diffs: stats,
                  range: { from: "snap-b1", to: "snap-b2" },
                })
              }
              yield* storage.write(key, content)
            }),
        }
        yield* SessionNs.readDiffRecord(racingPathB, info2.id)
        const afterB = yield* summary.diff({ sessionID: info2.id, patches: true })
        expect(calls).toEqual([undefined])
        expect(afterB[0]?.patch).toContain("+b")
      }),
    ),
  )

  it.live(
    "legacy patched session_diff is parsed once and skipped on subsequent stats reads and oversized patch requests",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const storage = yield* Storage.Service
        const info = yield* ssn.create({})
        const legacy = [{ file: "src/big.ts", patch: "x".repeat(4096), additions: 1, deletions: 0 }]
        yield* storage.write(["session_diff", info.id], legacy)

        let legacyReads = 0
        const counted: Storage.Interface = {
          ...storage,
          read: <T>(key: string[]) => {
            if (key[0] === "session_diff") legacyReads += 1
            return storage.read<T>(key)
          },
        }

        // First stats read parses session_diff once and caches stats into session_diff_record.
        const first = yield* SessionNs.readDiffRecord(counted, info.id)
        expect(first.diffs).toEqual([{ file: "src/big.ts", patch: "", additions: 1, deletions: 0 }])
        expect(legacyReads).toBe(1)

        // Subsequent stats reads hit session_diff_record via stat(session_diff) without reading session_diff.
        const second = yield* SessionNs.readDiffRecord(counted, info.id)
        expect(second.diffs).toEqual([{ file: "src/big.ts", patch: "", additions: 1, deletions: 0 }])
        expect(legacyReads).toBe(1)

        // Even patches=true refuses to re-read an oversized legacy session_diff past maxLegacyPatchBytes.
        const capped = yield* SessionNs.readDiffRecord(counted, info.id, {
          patches: true,
          maxLegacyPatchBytes: 1024,
        })
        expect(capped.diffs).toEqual([{ file: "src/big.ts", patch: "", additions: 1, deletions: 0 }])
        expect(legacyReads).toBe(1)
        // Original legacy file is never mutated by reads.
        expect(yield* storage.read<unknown>(["session_diff", info.id])).toEqual(legacy)
      }),
    ),
  )

  it.live(
    "an older engine writing session_diff with identical stats still wins over the stale record",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const storage = yield* Storage.Service
        const summary = yield* SessionSummary.Service
        const info = yield* ssn.create({})
        const userID = yield* seedTurn(info.id)
        yield* summary.summarize({ sessionID: info.id, messageID: userID })
        calls.length = 0

        // Same file and identical +1/-1 stats as the new engine's x -> y write, but an older
        // engine wrote x -> z with its own patch text: must not reuse the stale x -> y range.
        const older = {
          file: "src/example.ts",
          patch: "--- src/example.ts\n+++ src/example.ts\n@@ -1 +1 @@\n-x\n+z\n",
          additions: 1,
          deletions: 1,
          status: "modified" as const,
        }
        yield* storage.write(["session_diff", info.id], [older])

        expect(yield* summary.diff({ sessionID: info.id })).toEqual([{ ...older, patch: "" }])
        expect(yield* summary.diff({ sessionID: info.id, patches: true })).toEqual([older])
        expect(calls).toEqual([])
        expect(yield* ssn.diff(info.id)).toEqual([{ ...older, patch: "" }])
      }),
    ),
  )

  it.live(
    "same-stats overwrite with a different mirror stat does not reuse the stale range",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const storage = yield* Storage.Service
        const summary = yield* SessionSummary.Service
        const info = yield* ssn.create({})
        const userID = yield* seedTurn(info.id)
        yield* summary.summarize({ sessionID: info.id, messageID: userID })
        calls.length = 0

        // Simulate a record whose mirror stat no longer matches the current session_diff file
        // even though the stats-only JSON content is identical.
        const record = yield* storage.read<SessionNs.DiffRecord>(["session_diff_record", info.id])
        yield* storage.write(["session_diff_record", info.id], {
          ...record,
          mirror: { ...(record.mirror ?? { mtimeMs: 0, size: 0, ino: 0 }), mtimeMs: (record.mirror?.mtimeMs ?? 0) - 1000 },
        })

        expect(yield* summary.diff({ sessionID: info.id, patches: true })).toEqual([
          { file: "src/example.ts", patch: "", additions: 1, deletions: 1, status: "modified" },
        ])
        expect(calls).toEqual([])
      }),
    ),
  )

  it.live(
    "interleaved writes with identical stats do not stamp the newer mirror onto the older range",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const storage = yield* Storage.Service
        const summary = yield* SessionSummary.Service
        const info = yield* ssn.create({})
        const stats = [{ file: "src/example.ts", patch: "", additions: 1, deletions: 1, status: "modified" as const }]

        // Writer A writes the mirror for x -> y, then Writer B runs to completion for x -> z
        // with identical +1/-1 stats before Writer A finishes writing session_diff_record.
        const interleaved: Storage.Interface = {
          ...storage,
          writeWithStat: (key, content) =>
            Effect.gen(function* () {
              const stat = yield* storage.writeWithStat(key, content)
              if (key[0] === "session_diff") {
                yield* SessionNs.writeDiffRecord(storage, info.id, {
                  diffs: stats,
                  range: { from: "snap-x", to: "snap-z" },
                })
              }
              return stat
            }),
        }

        yield* SessionNs.writeDiffRecord(interleaved, info.id, {
          diffs: stats,
          range: { from: "snap-x", to: "snap-y" },
        })

        // Writer A landed last on session_diff_record with its own mirror stat (not B's), so
        // readDiffRecord sees the stat mismatch and returns stats only without recomputing x -> y.
        expect(yield* summary.diff({ sessionID: info.id, patches: true })).toEqual(stats)
        expect(calls).toEqual([])
      }),
    ),
  )

  it.live(
    "readDiffRecord drops range when the session_diff mirror is absent",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const storage = yield* Storage.Service
        const summary = yield* SessionSummary.Service
        const info = yield* ssn.create({})
        const userID = yield* seedTurn(info.id)
        yield* summary.summarize({ sessionID: info.id, messageID: userID })
        calls.length = 0

        yield* storage.remove(["session_diff", info.id])

        const bySession = yield* summary.diff({ sessionID: info.id, patches: true })
        expect(calls).toEqual([])
        expect(bySession).toEqual([
          { file: "src/example.ts", patch: "", additions: 1, deletions: 1, status: "modified" },
        ])
      }),
    ),
  )
})
