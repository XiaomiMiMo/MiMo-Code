import { afterEach, expect, test } from "bun:test"
import { GlobalBus, type GlobalEvent } from "../../src/bus/global"
import { registerDisposer } from "../../src/effect/instance-registry"
import { Instance } from "../../src/project/instance"
import { tmpdir } from "../fixture/fixture"

afterEach(async () => {
  Instance.configureEviction()
  await Instance.disposeAll()
})

async function waitFor(predicate: () => boolean, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw new Error("Timed out waiting for condition")
}

test("LRU eviction respects minIdleMs cooldown and evicts oldest idle instance once cooled down", async () => {
  await using d1 = await tmpdir()
  await using d2 = await tmpdir()
  await using d3 = await tmpdir()

  const disposed: string[] = []
  const unregister = registerDisposer(async (directory) => {
    disposed.push(directory)
  })

  try {
    // Use a cooldown comfortably larger than Project.fromDirectory boot latency.
    Instance.configureEviction({ max: 2, minIdleMs: 3_000, idleTtlMs: 60_000, sweepIntervalMs: 500 })

    // Rapidly populate 3 directories within cooldown: none should be evicted yet.
    await Instance.provide({ directory: d1.path, fn: () => undefined })
    await Instance.provide({ directory: d2.path, fn: () => undefined })
    await Instance.provide({ directory: d3.path, fn: () => undefined })
    expect(disposed).toEqual([])
    expect(Instance.stats().cached).toBe(3)

    // Lower cooldown, let d1 & d2 cool down, then touch d1 so d2 becomes the least-recently-used idle directory.
    Instance.configureEviction({ max: 2, minIdleMs: 80, idleTtlMs: 60_000, sweepIntervalMs: 500 })
    await Bun.sleep(100)
    await Instance.provide({ directory: d1.path, fn: () => undefined })

    await waitFor(() => disposed.includes(d2.path))
    expect(disposed).toEqual([d2.path])
    expect(Instance.stats().cached).toBe(2)
    expect(Instance.stats().gates).toBe(2)
  } finally {
    unregister()
  }
})

test("active requests and execution claims are never evicted by LRU or TTL", async () => {
  await using d1 = await tmpdir()
  await using d2 = await tmpdir()
  await using d3 = await tmpdir()

  const disposed: string[] = []
  const unregister = registerDisposer(async (directory) => {
    disposed.push(directory)
  })

  const entered = Promise.withResolvers<void>()
  const releaseReq = Promise.withResolvers<void>()
  let releaseClaim: (() => void) | undefined

  try {
    Instance.configureEviction({ max: 1, minIdleMs: 0, idleTtlMs: 30, sweepIntervalMs: 15 })

    // d1 has an active request
    const activeReq = Instance.provide({
      directory: d1.path,
      fn: async () => {
        entered.resolve()
        await releaseReq.promise
      },
    })
    await entered.promise

    // d2 claims execution before its request exits so it stays protected
    await Instance.provide({
      directory: d2.path,
      fn: () => {
        releaseClaim = Instance.claim(d2.path)
      },
    })

    // d3 is idle and immediately eligible once its request exits
    await Instance.provide({ directory: d3.path, fn: () => undefined })

    await waitFor(() => disposed.includes(d3.path))
    await Bun.sleep(60)
    // Neither d1 (request) nor d2 (claim) may be evicted while busy.
    expect(disposed).toEqual([d3.path])

    // Release d2's claim: now d2 becomes eligible and gets evicted.
    releaseClaim!()
    releaseClaim = undefined
    await waitFor(() => disposed.includes(d2.path))

    // Release d1's request: now d1 becomes eligible and gets evicted on TTL sweep.
    releaseReq.resolve()
    await activeReq
    await waitFor(() => disposed.includes(d1.path))
    expect(Instance.stats()).toEqual({ cached: 0, gates: 0 })
  } finally {
    releaseReq.resolve()
    releaseClaim?.()
    unregister()
  }
})

test("TTL sweep evicts stale idle instances, emits server.instance.disposed, and cleans up gates", async () => {
  await using d1 = await tmpdir()

  const events: string[] = []
  const onEvent = (event: GlobalEvent) => {
    if (event.payload.type === "server.instance.disposed" && event.directory) {
      events.push(event.directory)
    }
  }
  GlobalBus.on("event", onEvent)

  try {
    Instance.configureEviction({ max: 24, minIdleMs: 20, idleTtlMs: 40, sweepIntervalMs: 15 })
    await Instance.provide({ directory: d1.path, fn: () => undefined })
    expect(Instance.stats()).toEqual({ cached: 1, gates: 1 })

    await waitFor(() => events.includes(d1.path))
    await waitFor(() => Instance.stats().gates === 0)
    expect(Instance.stats()).toEqual({ cached: 0, gates: 0 })

    // Checking refreshStatus for a disposed directory must not recreate a gate entry.
    expect(Instance.refreshStatus(d1.path).state).toBe("applied")
    expect(Instance.stats().gates).toBe(0)
  } finally {
    GlobalBus.off("event", onEvent)
  }
})

test("disposeDirectory and disposeAll clean up gates entries", async () => {
  await using d1 = await tmpdir()
  await using d2 = await tmpdir()

  await Instance.provide({ directory: d1.path, fn: () => undefined })
  await Instance.provide({ directory: d2.path, fn: () => undefined })
  expect(Instance.stats()).toEqual({ cached: 2, gates: 2 })

  await Instance.disposeDirectory(d1.path)
  await waitFor(() => Instance.stats().gates === 1)
  expect(Instance.stats()).toEqual({ cached: 1, gates: 1 })

  await Instance.disposeAll()
  await waitFor(() => Instance.stats().gates === 0)
  expect(Instance.stats()).toEqual({ cached: 0, gates: 0 })
})

test("failed background idle eviction does not permanently wedge subsequent Instance.provide calls", async () => {
  await using d1 = await tmpdir()

  let attempts = 0
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const unregister = registerDisposer(async (directory) => {
    if (directory !== d1.path) return
    attempts++
    if (attempts === 1) {
      started.resolve()
      await release.promise
      throw new Error("transient eviction disposer failure")
    }
  })

  try {
    Instance.configureEviction({ max: 24, minIdleMs: 20, idleTtlMs: 30, sweepIntervalMs: 15 })
    await Instance.provide({ directory: d1.path, fn: () => "initial" })

    // Wait for TTL sweep to start background eviction and hold it in flight.
    await started.promise

    // A concurrent provide() waiting on the failing background eviction must recover cleanly.
    const concurrent = Instance.provide({ directory: d1.path, fn: () => "recovered-concurrent" })
    release.resolve()
    expect(await concurrent).toBe("recovered-concurrent")
    expect(attempts).toBe(1)

    // Subsequent provide() after a failed idle eviction must also succeed (not wedged with InstanceBusyError).
    expect(await Instance.provide({ directory: d1.path, fn: () => "recovered-after" })).toBe("recovered-after")
    expect(Instance.refreshStatus(d1.path).state).toBe("applied")
  } finally {
    release.resolve()
    unregister()
  }
})

test("[S6/S6b] background LRU/TTL eviction does not mark refreshStatus pending or block updateIdle", async () => {
  await using d1 = await tmpdir()
  await using d2 = await tmpdir()

  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const unregister = registerDisposer(async (directory) => {
    if (directory !== d1.path) return
    started.resolve()
    await release.promise
  })

  try {
    Instance.configureEviction({ max: 1, minIdleMs: 20, idleTtlMs: 60_000 })
    await Instance.provide({ directory: d1.path, fn: () => undefined })
    await Bun.sleep(35)
    await Instance.provide({ directory: d2.path, fn: () => undefined })
    await started.promise

    // Pure background eviction must not report pending refreshStatus or block updateIdle.
    expect(Instance.refreshStatus().state).toBe("applied")
    expect(Instance.refreshStatus(d1.path).state).toBe("applied")
    const seen: string[] = []
    const updated = await Instance.updateIdle(async (contexts) => {
      seen.push(...contexts.map((ctx) => ctx.directory))
    })
    expect(updated).toBe(true)
    expect(seen).toEqual([d2.path])
  } finally {
    release.resolve()
    unregister()
  }
})

test("[L1] failed boot, expected miss, and rejected claim/reload leave zero orphan gates", async () => {
  await using d1 = await tmpdir()
  await using d2 = await tmpdir()

  // Boot failure cleans up gate on leave.
  await expect(
    Instance.provide({
      directory: d1.path,
      init: async () => {
        throw new Error("boot boom")
      },
      fn: () => undefined,
    }),
  ).rejects.toThrow("boot boom")
  expect(Instance.stats()).toEqual({ cached: 0, gates: 0 })

  // Expected miss cleans up gate on leave.
  await expect(
    Instance.provide({
      directory: d1.path,
      expected: { directory: d1.path, worktree: d1.path, project: {} as never },
      fn: () => undefined,
    }),
  ).rejects.toThrow("Instance busy")
  expect(Instance.stats()).toEqual({ cached: 0, gates: 0 })

  // Claim / reload rejected during quiesce create no orphan gate; reload also rejects quiescing [S10].
  await Instance.quiesce({ timeoutMs: 2000 })
  try {
    expect(() => Instance.claim(d2.path)).toThrow("Instance busy")
    await expect(Instance.reload({ directory: d2.path })).rejects.toThrow("Instance busy")
    expect(Instance.stats()).toEqual({ cached: 0, gates: 0 })
  } finally {
    Instance.resumeAdmission()
  }
})

test("[L2-toggle / L2d] configureEviction re-arms sweepTimer on 0->positive toggle and drains idleTtlMs=0 overflow after cooldown", async () => {
  await using d1 = await tmpdir()
  await using d2 = await tmpdir()

  // L2-toggle: toggling idleTtlMs from 0 back to >0 re-arms sweepTimer.
  Instance.configureEviction({ max: 24, minIdleMs: 10, idleTtlMs: 0 })
  await Instance.provide({ directory: d1.path, fn: () => undefined })
  expect(Instance.stats()).toEqual({ cached: 1, gates: 1 })
  Instance.configureEviction({ max: 24, minIdleMs: 15, idleTtlMs: 25, sweepIntervalMs: 10 })
  await waitFor(() => Instance.stats().cached === 0)
  expect(Instance.stats()).toEqual({ cached: 0, gates: 0 })

  // L2d: idleTtlMs=0 with overflow entries in cooldown still drains to <= max once cooldown elapses.
  Instance.configureEviction({ max: 24, minIdleMs: 120, idleTtlMs: 0, sweepIntervalMs: 15 })
  await Instance.provide({ directory: d1.path, fn: () => undefined })
  await Instance.provide({ directory: d2.path, fn: () => undefined })
  // Both are warm in cache (<1ms hit), then tighten max=1 while both are fresh in cooldown.
  await Instance.provide({ directory: d1.path, fn: () => undefined })
  await Instance.provide({ directory: d2.path, fn: () => undefined })
  Instance.configureEviction({ max: 1, minIdleMs: 120, idleTtlMs: 0, sweepIntervalMs: 15 })
  expect(Instance.stats().cached).toBe(2)
  await waitFor(() => Instance.stats().cached === 1, 2000)
  expect(Instance.stats()).toEqual({ cached: 1, gates: 1 })
})

test("[S8 / L3 / S7] reload does not livelock concurrent provide during boot, and failed dispose does not wedge quiesce or allow claim", async () => {
  await using d1 = await tmpdir()

  await Instance.provide({ directory: d1.path, fn: () => undefined })

  // S8: concurrent provide() during reload boot suspends cleanly without spinning.
  const bootStarted = Promise.withResolvers<void>()
  const releaseBoot = Promise.withResolvers<void>()
  const reloading = Instance.reload({
    directory: d1.path,
    init: async () => {
      bootStarted.resolve()
      await releaseBoot.promise
    },
  })
  await bootStarted.promise
  const waitingProvide = Instance.provide({ directory: d1.path, fn: () => "after-reload" })
  await Bun.sleep(20)
  releaseBoot.resolve()
  await reloading
  expect(await waitingProvide).toBe("after-reload")

  // L3 / S7: failed dispose blocks claim() via failed state and does not wedge quiesce() drain.
  let failOnce = true
  const unregister = registerDisposer(async (directory) => {
    if (directory !== d1.path) return
    if (failOnce) {
      failOnce = false
      throw new Error("dispose failure once")
    }
  })
  try {
    await Instance.disposeDirectory(d1.path)
    expect(() => Instance.claim(d1.path)).toThrow("Instance busy")
    await Instance.quiesce({ timeoutMs: 2000 })
    expect(Instance.stats()).toEqual({ cached: 0, gates: 0 })
  } finally {
    Instance.resumeAdmission()
    unregister()
  }
})

test("[S2 / L2d-reload / L2d-disposeFail] quiesce blocks competing disposeDirectory, and reload/failed-dispose re-arm idleTtlMs=0 overflow draining", async () => {
  await using d1 = await tmpdir()
  await using d2 = await tmpdir()

  // S2: disposeDirectory during quiesce throws InstanceBusyError instead of double-disposing d2.
  await Instance.provide({ directory: d1.path, fn: () => undefined })
  await Instance.provide({ directory: d2.path, fn: () => undefined })
  const d1DisposeStarted = Promise.withResolvers<void>()
  const releaseD1Dispose = Promise.withResolvers<void>()
  let d2Disposals = 0
  let d2Concurrent = 0
  let d2MaxConcurrent = 0
  const unregisterS2 = registerDisposer(async (directory) => {
    if (directory === d1.path) {
      d1DisposeStarted.resolve()
      await releaseD1Dispose.promise
    }
    if (directory === d2.path) {
      d2Disposals++
      d2Concurrent++
      d2MaxConcurrent = Math.max(d2MaxConcurrent, d2Concurrent)
      await Bun.sleep(15)
      d2Concurrent--
    }
  })
  try {
    const quiescingPromise = Instance.quiesce({ timeoutMs: 5000 })
    await d1DisposeStarted.promise
    await expect(Instance.disposeDirectory(d2.path)).rejects.toThrow("Instance busy")
    await Instance.disposeAll()
    releaseD1Dispose.resolve()
    await quiescingPromise
    expect(d2Disposals).toBe(1)
    expect(d2MaxConcurrent).toBe(1)
  } finally {
    releaseD1Dispose.resolve()
    Instance.resumeAdmission()
    unregisterS2()
  }

  // L2d-reload: idleTtlMs=0 overflow created by reload() drains back to <= max after cooldown.
  Instance.configureEviction({ max: 1, minIdleMs: 50, idleTtlMs: 0, sweepIntervalMs: 15 })
  await Instance.provide({ directory: d1.path, fn: () => undefined })
  await Instance.reload({ directory: d2.path })
  await waitFor(() => Instance.stats().cached === 1, 2000)
  expect(Instance.stats()).toEqual({ cached: 1, gates: 1 })

  // L2d-disposeFail: idleTtlMs=0 overflow restored after explicit dispose failure drains evictable sibling.
  await Instance.disposeAll()
  Instance.configureEviction({ max: 24, minIdleMs: 60, idleTtlMs: 0, sweepIntervalMs: 15 })
  await Instance.provide({ directory: d1.path, fn: () => undefined })
  const failDisposeStarted = Promise.withResolvers<void>()
  const releaseFailDispose = Promise.withResolvers<void>()
  let shouldFailD1 = true
  const unregisterFail = registerDisposer(async (directory) => {
    if (directory === d1.path && shouldFailD1) {
      shouldFailD1 = false
      failDisposeStarted.resolve()
      await releaseFailDispose.promise
      throw new Error("explicit dispose failed")
    }
  })
  try {
    const disposingD1 = Instance.disposeDirectory(d1.path)
    await failDisposeStarted.promise
    await Instance.provide({ directory: d2.path, fn: () => undefined })
    Instance.configureEviction({ max: 1, minIdleMs: 40, idleTtlMs: 0, sweepIntervalMs: 15 })
    releaseFailDispose.resolve()
    await disposingD1
    // d1 stays cached in failed state; d2 becomes overflow and drains once its cooldown elapses.
    await waitFor(() => Instance.stats().cached === 1, 2000)
  } finally {
    releaseFailDispose.resolve()
    unregisterFail()
    await Instance.disposeAll()
  }
})

test("[B1 / B2] quiesce post-timeout settlement clears pending/orphan gate cleanly and quiesce dispose rejection preserves fail-closed S7", async () => {
  await using d1 = await tmpdir()

  // B1: quiesce() times out while disposeCached is running; a post-timeout disposeDirectory() bumps
  // requested/pending and reuses state.closing; late fulfillment settles applied/pending cleanly with
  // zero orphan gate and without spuriously disposing the next provide().
  await Instance.provide({ directory: d1.path, fn: () => undefined })
  let disposals = 0
  let holdFirst = true
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const unregisterB1 = registerDisposer(async (directory) => {
    if (directory !== d1.path) return
    disposals++
    if (holdFirst) {
      holdFirst = false
      started.resolve()
      await release.promise
    }
  })
  try {
    const q = Instance.quiesce({ timeoutMs: 80 })
    await started.promise
    await expect(q).rejects.toThrow(/timed out/i)

    // Post-timeout disposeDirectory while quiesce's disposeCached is still in flight.
    const concurrentDispose = Instance.disposeDirectory(d1.path)
    release.resolve()
    await concurrentDispose

    expect(Instance.stats()).toEqual({ cached: 0, gates: 0 })
    expect(Instance.refreshStatus().state).toBe("applied")
    expect(Instance.refreshStatus(d1.path).state).toBe("applied")
    expect(await Instance.updateIdle(async () => {})).toBe(true)

    // Next provide() must stay cached (not spuriously disposed on leave()).
    await Instance.provide({ directory: d1.path, fn: () => undefined })
    expect(Instance.stats()).toEqual({ cached: 1, gates: 1 })
    expect(disposals).toBe(1)
  } finally {
    release.resolve()
    Instance.resumeAdmission()
    unregisterB1()
    await Instance.disposeAll()
  }

  // B2: quiesce() disposal failure keeps provide() and claim() blocked (S7) until a later dispose succeeds.
  await Instance.provide({ directory: d1.path, fn: () => undefined })
  let failOnce = true
  const unregisterB2 = registerDisposer(async (directory) => {
    if (directory !== d1.path) return
    if (failOnce) {
      failOnce = false
      throw new Error("quiesce disposer boom")
    }
  })
  try {
    await expect(Instance.quiesce({ timeoutMs: 2000 })).rejects.toThrow("Instance disposal failed")
    await expect(Instance.provide({ directory: d1.path, fn: () => undefined })).rejects.toThrow("Instance busy")
    expect(() => Instance.claim(d1.path)).toThrow("Instance busy")
    expect(Instance.refreshStatus(d1.path).state).toBe("pending")

    // Explicit dispose retries and clears failed state cleanly.
    await Instance.disposeDirectory(d1.path)
    expect(Instance.stats()).toEqual({ cached: 0, gates: 0 })
    expect(Instance.refreshStatus(d1.path).state).toBe("applied")
  } finally {
    Instance.resumeAdmission()
    unregisterB2()
  }

  // Note #2: reload() boot failure leaves a failed gate with no cache entry; quiesce() cleans it up.
  await Instance.provide({ directory: d1.path, fn: () => undefined })
  await expect(
    Instance.reload({
      directory: d1.path,
      init: async () => {
        throw new Error("reload boot boom")
      },
    }),
  ).rejects.toThrow("reload boot boom")
  expect(Instance.stats()).toEqual({ cached: 0, gates: 1 })
  await Instance.quiesce({ timeoutMs: 2000 })
  try {
    expect(Instance.stats()).toEqual({ cached: 0, gates: 0 })
  } finally {
    Instance.resumeAdmission()
  }
})
