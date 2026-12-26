import { describe, expect, test } from "bun:test"
import { AsyncQueue } from "../../src/util/queue"

describe("util.AsyncQueue", () => {
  test("delivers items in FIFO order when buffered", async () => {
    const q = new AsyncQueue<number>()
    q.push(1)
    q.push(2)
    q.push(3)
    expect(await q.next()).toBe(1)
    expect(await q.next()).toBe(2)
    expect(await q.next()).toBe(3)
  })

  test("resolves a pending waiter as soon as an item is pushed", async () => {
    const q = new AsyncQueue<string>()
    const pending = q.next()
    q.push("hello")
    expect(await pending).toBe("hello")
  })

  test("unbounded by default: buffers without dropping", () => {
    const q = new AsyncQueue<number>()
    for (let i = 0; i < 10_000; i++) q.push(i)
    expect(q.size).toBe(10_000)
  })

  test("bounded queue caps buffered size by dropping oldest items", () => {
    const q = new AsyncQueue<number>({ capacity: 3 })
    q.push(1)
    q.push(2)
    q.push(3)
    q.push(4) // drops 1
    q.push(5) // drops 2
    expect(q.size).toBe(3)
  })

  test("bounded queue keeps the newest items after dropping", async () => {
    const q = new AsyncQueue<number>({ capacity: 2 })
    for (let i = 1; i <= 100; i++) q.push(i)
    expect(q.size).toBe(2)
    expect(await q.next()).toBe(99)
    expect(await q.next()).toBe(100)
  })

  test("bounded queue reports how many items were dropped", () => {
    const q = new AsyncQueue<number>({ capacity: 2 })
    expect(q.dropped).toBe(0)
    q.push(1)
    q.push(2)
    q.push(3)
    q.push(4)
    expect(q.dropped).toBe(2)
  })

  test("pushing to a waiter does not count as buffered or dropped", async () => {
    const q = new AsyncQueue<number>({ capacity: 1 })
    const pending = q.next()
    q.push(42)
    expect(await pending).toBe(42)
    expect(q.size).toBe(0)
    expect(q.dropped).toBe(0)
  })

  test("preserves undefined and null payloads cleanly", async () => {
    const q = new AsyncQueue<number | undefined | null>({ capacity: 4 })
    q.push(undefined)
    q.push(null)
    q.push(0)
    expect(q.size).toBe(3)
    expect(await q.next()).toBeUndefined()
    expect(await q.next()).toBeNull()
    expect(await q.next()).toBe(0)
    expect(q.size).toBe(0)
  })

  test("resolves many concurrent waiters in strict FIFO order", async () => {
    const q = new AsyncQueue<number>()
    const count = 2_000
    const promises: Promise<number>[] = []
    for (let i = 0; i < count; i++) {
      promises.push(q.next())
    }
    for (let i = 0; i < count; i++) {
      q.push(i)
    }
    const results = await Promise.all(promises)
    for (let i = 0; i < count; i++) {
      expect(results[i]).toBe(i)
    }
    expect(q.size).toBe(0)
    expect(q.dropped).toBe(0)
  })

  test("does not retain references to popped, dropped, or cleared items", async () => {
    const q = new AsyncQueue<{ id: number }>({ capacity: 4 })
    const buf = () => (q as unknown as { buf: unknown[] }).buf

    for (let i = 0; i < 10; i++) {
      q.push({ id: i })
    }
    expect(q.size).toBe(4)
    expect(q.dropped).toBe(6)

    // Pop 2 items: those 2 slots must be cleared to undefined.
    expect((await q.next()).id).toBe(6)
    expect((await q.next()).id).toBe(7)
    const nonUndefinedAfterPop = buf().filter((slot) => slot !== undefined)
    expect(nonUndefinedAfterPop.length).toBe(2)

    // Clear remaining items: every slot must be undefined.
    q.clear()
    expect(q.size).toBe(0)
    expect(buf().every((slot) => slot === undefined)).toBe(true)
  })

  test("matches reference FIFO + drop-oldest model across randomized fuzz sequences", async () => {
    // Deterministic PRNG (mulberry32) so failures are 100% reproducible.
    let seed = 0x5f3759df
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }

    const capacities = [1, 2, 3, 7, 16, 17, 32, 65, Infinity]
    for (const capacity of capacities) {
      const q = new AsyncQueue<number>({ capacity })
      const refBuf: number[] = []
      const refWaiters: Array<(v: number) => void> = []
      let refDropped = 0
      const actualResolved: number[] = []
      const refResolved: number[] = []
      let seq = 0

      for (let step = 0; step < 1_500; step++) {
        const r = rand()
        if (r < 0.55) {
          // push
          const val = seq++
          q.push(val)
          const w = refWaiters.shift()
          if (w) {
            w(val)
          } else {
            if (refBuf.length >= capacity) {
              refBuf.shift()
              refDropped++
            }
            refBuf.push(val)
          }
        } else if (r < 0.96) {
          // next
          const pActual = q.next().then((v) => {
            actualResolved.push(v)
          })
          const pRef = (
            refBuf.length > 0
              ? Promise.resolve(refBuf.shift()!)
              : new Promise<number>((resolve) => refWaiters.push(resolve))
          ).then((v) => {
            refResolved.push(v)
          })
          void pActual
          void pRef
        } else if (refWaiters.length === 0) {
          // clear when no waiters pending
          q.clear()
          refBuf.length = 0
        }

        expect(q.size).toBe(refBuf.length)
        expect(q.dropped).toBe(refDropped)
      }

      // Satisfy any remaining waiters and drain remaining buffer.
      while (refWaiters.length > 0) {
        const val = seq++
        q.push(val)
        refWaiters.shift()!(val)
      }
      while (refBuf.length > 0) {
        const expected = refBuf.shift()!
        const actual = await q.next()
        expect(actual).toBe(expected)
      }
      await Promise.resolve()
      await Promise.resolve()
      expect(actualResolved).toEqual(refResolved)
      expect(q.size).toBe(0)
      expect(q.dropped).toBe(refDropped)
    }
  })

  test("handles 100k bounded overflow pushes in O(N) time", async () => {
    const capacity = 10_000
    const total = 100_000
    const q = new AsyncQueue<number>({ capacity })

    const start = performance.now()
    for (let i = 0; i < total; i++) {
      q.push(i)
    }
    const elapsedMs = performance.now() - start

    expect(q.size).toBe(capacity)
    expect(q.dropped).toBe(total - capacity)
    // O(N^2) Array.shift() takes seconds; ring buffer takes a few milliseconds.
    expect(elapsedMs).toBeLessThan(500)

    const first = await q.next()
    expect(first).toBe(total - capacity)
    let last = first
    while (q.size > 0) {
      last = await q.next()
    }
    expect(last).toBe(total - 1)
    expect(q.size).toBe(0)
  })

  test("normalizes fractional, zero, negative, NaN, and Infinity capacities safely", async () => {
    // Fractional capacity 1.5 -> floors to 1 without corrupting the ring buffer.
    const q15 = new AsyncQueue<number>({ capacity: 1.5 })
    q15.push(1)
    q15.push(2)
    expect(q15.size).toBe(1)
    expect(q15.dropped).toBe(1)
    expect(await q15.next()).toBe(2)
    expect(q15.size).toBe(0)

    // Fractional capacity 2.9 -> floors to 2.
    const q29 = new AsyncQueue<number>({ capacity: 2.9 })
    q29.push(10)
    q29.push(20)
    q29.push(30)
    expect(q29.size).toBe(2)
    expect(q29.dropped).toBe(1)
    expect(await q29.next()).toBe(20)
    expect(await q29.next()).toBe(30)
    expect(q29.size).toBe(0)

    // 0.5, 0, -1, -Infinity, NaN all normalize to 0 (drop when no waiter, deliver when waiter exists).
    for (const cap of [0.5, 0, -1, -Infinity, Number.NaN]) {
      const q0 = new AsyncQueue<string>({ capacity: cap })
      q0.push("a")
      q0.push("b")
      expect(q0.size).toBe(0)
      expect(q0.dropped).toBe(2)

      const waiter = q0.next()
      q0.push("direct")
      expect(await waiter).toBe("direct")
      expect(q0.size).toBe(0)
      expect(q0.dropped).toBe(2)
    }

    // Explicit Infinity stays unbounded.
    const qInf = new AsyncQueue<number>({ capacity: Infinity })
    for (let i = 0; i < 100; i++) qInf.push(i)
    expect(qInf.size).toBe(100)
    expect(qInf.dropped).toBe(0)
  })

  test("supports clear() followed by subsequent pushes and drains across small and large buffers", async () => {
    for (const initialCount of [5, 200]) {
      const q = new AsyncQueue<number>({ capacity: 500 })
      for (let i = 0; i < initialCount; i++) q.push(i)
      expect(q.size).toBe(initialCount)

      q.clear()
      expect(q.size).toBe(0)
      if (initialCount > 64) {
        expect((q as unknown as { buf: unknown[] }).buf.length).toBe(0)
      }

      // Calling clear() again on empty queue is a no-op.
      q.clear()
      expect(q.size).toBe(0)

      // Push and drain fresh items after clear().
      for (let i = 1000; i < 1020; i++) q.push(i)
      expect(q.size).toBe(20)
      for (let i = 1000; i < 1020; i++) {
        expect(await q.next()).toBe(i)
      }
      expect(q.size).toBe(0)
    }
  })

  test("shrinks resolvers backing array after a large waiter spike drains", async () => {
    const q = new AsyncQueue<number>()
    const resolvers = () => (q as unknown as { resolvers: unknown[] }).resolvers

    const pending: Promise<number>[] = []
    for (let i = 0; i < 200; i++) {
      pending.push(q.next())
    }
    expect(resolvers().length).toBe(200)

    const initialRef = resolvers()
    for (let i = 0; i < 200; i++) {
      q.push(i)
    }
    expect(await Promise.all(pending)).toEqual(Array.from({ length: 200 }, (_, i) => i))

    // Backing array must be replaced with a fresh empty array after > 64 waiter spike.
    expect(resolvers().length).toBe(0)
    expect(resolvers()).not.toBe(initialRef)

    // Subsequent waiter delivery works cleanly.
    const next = q.next()
    q.push(999)
    expect(await next).toBe(999)
  })
})
