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
