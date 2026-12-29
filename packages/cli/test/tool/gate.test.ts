import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { testEffect } from "../lib/effect"
import { FailCascadeError, ToolGate } from "../../src/tool/gate"

const it = testEffect(Layer.empty)

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function expectPending(p: Promise<unknown>): Promise<void> {
  let settled = false
  void p.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    },
  )
  await sleep(15)
  expect(settled).toBe(false)
}

describe("tool.gate execution", () => {
  it.live("fiber interruption removes a waiter without waiting for the active tool", () =>
    Effect.gen(function* () {
      const gate = new ToolGate()
      const held = yield* Effect.promise(() => gate.enter("bash", "held"))
      yield* Effect.addFinalizer(() => Effect.sync(() => gate.leave(held)))
      const fiber = yield* gate.run("write", "queued", Effect.die("cancelled tool ran")).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      expect(gate.queuedCount).toBe(1)
      yield* Fiber.interrupt(fiber).pipe(Effect.timeout("1 second"))
      expect(gate.queuedCount).toBe(0)
      expect(gate.runningCount).toBe(1)
    }),
  )

  it.live("interruption immediately after admission does not leak the slot", () =>
    Effect.gen(function* () {
      const gate = new ToolGate()
      const held = yield* Effect.promise(() => gate.enter("bash", "held"))
      const fiber = yield* gate.run("write", "queued", Effect.never).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      expect(gate.queuedCount).toBe(1)
      gate.leave(held)
      yield* Fiber.interrupt(fiber).pipe(Effect.timeout("1 second"))
      expect(gate.queuedCount).toBe(0)
      expect(gate.runningCount).toBe(0)
    }),
  )

  it.live("abort immediately after admission prevents the tool body from starting", () =>
    Effect.gen(function* () {
      const gate = new ToolGate()
      const ctrl = new AbortController()
      const held = yield* Effect.promise(() => gate.enter("bash", "held"))
      let ran = false
      const fiber = yield* gate
        .run(
          "write",
          "queued",
          Effect.sync(() => {
            ran = true
          }),
          { signal: ctrl.signal },
        )
        .pipe(Effect.exit, Effect.forkChild)
      yield* Effect.yieldNow
      gate.leave(held)
      ctrl.abort()
      const exit = yield* Fiber.join(fiber)
      expect(exit._tag).toBe("Failure")
      expect(ran).toBe(false)
      expect(gate.runningCount).toBe(0)
    }),
  )

  it.live("interrupted execution retains the slot until cleanup completes", () =>
    Effect.gen(function* () {
      const gate = new ToolGate()
      const started = yield* Deferred.make<void>()
      const cleaning = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const fiber = yield* gate
        .run(
          "bash",
          "active",
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            yield* Effect.never
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                yield* Deferred.succeed(cleaning, undefined)
                yield* Deferred.await(finish)
              }),
            ),
          ),
        )
        .pipe(Effect.forkChild)
      yield* Deferred.await(started)
      const stopping = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild)
      yield* Deferred.await(cleaning)
      const next = gate.enter("write", "next")
      expect(gate.queuedCount).toBe(1)
      expect(gate.runningCount).toBe(1)
      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(stopping)
      gate.leave(yield* Effect.promise(() => next))
      expect(gate.runningCount).toBe(0)
    }),
  )

  it.live("tool failure releases its slot", () =>
    Effect.gen(function* () {
      const gate = new ToolGate()
      yield* gate.run("bash", "failed", Effect.fail(new Error("tool failed"))).pipe(Effect.exit)
      expect(gate.runningCount).toBe(0)
      const next = yield* gate.run("read", "next", Effect.succeed("read")).pipe(Effect.flip)
      expect(next.message).toBe("Tool call cancelled because an earlier tool call in this response failed.")
    }),
  )
})

describe("tool.gate", () => {
  async function expectCancelled(waiter: Promise<string>) {
    expect(await waiter.catch((error: unknown) => error)).toBeInstanceOf(FailCascadeError)
  }

  test.each([1, 2, 127])("bash exit %i preserves reads only up to the first barrier", async (exit) => {
    const gate = new ToolGate()
    const command = await gate.enter("bash", "command")
    const read = gate.enter("read", "read")
    const write = gate.enter("write", "write")
    const following = gate.enter("grep", "following")
    gate.fail("bash", exit)
    expect(gate.runningCount).toBe(1)
    gate.leave(command)
    gate.leave(await read)
    await expectCancelled(write)
    await expectCancelled(following)
    await expectCancelled(gate.enter("read", "late"))
    expect(gate.runningCount).toBe(0)
    expect(gate.queuedCount).toBe(0)
  })

  test("exit 127 keeps the queued image but closes on the next shell inspection", async () => {
    const gate = new ToolGate()
    const command = await gate.enter("bash", "command")
    const image = gate.enter("read_image", "image")
    const inspect = gate.enter("bash", "inspect", { inspection: true })
    const late = gate.enter("read", "late")
    gate.fail("bash", 127)
    gate.leave(command)
    gate.leave(await image)
    await expectCancelled(inspect)
    await expectCancelled(late)
  })

  test("a later ordinary failure cannot restore inspections after exit 127", async () => {
    const gate = new ToolGate()
    gate.fail("bash", 127)
    gate.fail("bash", 1)
    gate.leave(await gate.enter("read", "read"))
    await expectCancelled(gate.enter("bash", "inspect", { inspection: true }))
  })

  test.each([124, 126, 143])("bash exit %i still cancels a queued image", async (exit) => {
    const gate = new ToolGate()
    gate.fail("bash", exit)
    await expectCancelled(gate.enter("read_image", "image"))
  })

  test("another failure closes a batch previously restricted to reads", async () => {
    const gate = new ToolGate()
    gate.fail("bash", 1)
    gate.leave(await gate.enter("grep", "late"))
    gate.fail("bash")
    gate.fail("bash", 2)
    await expectCancelled(gate.enter("read", "blocked"))
  })

  test("a Bash inspection stays exclusive and the hint never admits a write", async () => {
    const gate = new ToolGate()
    gate.fail("bash", 1)
    const inspect = await gate.enter("bash", "inspect", { inspection: true })
    const read = gate.enter("read", "read")
    expect(gate.queuedCount).toBe(1)
    gate.leave(inspect)
    gate.leave(await read)
    await expectCancelled(gate.enter("write", "write", { inspection: true }))
  })

  test("read/grep/glob enter concurrently without leave", async () => {
    const gate = new ToolGate()
    const tokens = await Promise.all([gate.enter("read", "r1"), gate.enter("grep", "g1"), gate.enter("glob", "gl1")])
    expect(gate.runningCount).toBe(3)
    expect(gate.queuedCount).toBe(0)
    tokens.forEach((token) => gate.leave(token))
  })

  test.each([
    "edit",
    "write",
    "apply_patch",
    "bash",
    "task",
    "question",
    "mcp_example",
    "custom",
    "actor",
    "exec",
    "workflow",
    "session",
  ])("%s is exclusive against reads and itself", async (tool) => {
    const gate = new ToolGate()
    const first = await gate.enter(tool, "first")
    const read = gate.enter("read", "read")
    const next = gate.enter(tool, "next")
    await expectPending(read)
    await expectPending(next)
    gate.leave(first)
    const reading = await read
    await expectPending(next)
    gate.leave(reading)
    gate.leave(await next)
    expect(gate.runningCount).toBe(0)
  })

  test("edit and write serialize without inspecting their arguments or paths", async () => {
    const gate = new ToolGate()
    const first = await gate.enter("edit", "edit")
    const next = gate.enter("write", "write")
    await expectPending(next)
    expect(gate.runningCount).toBe(1)
    gate.leave(first)
    gate.leave(await next)
  })

  test("FIFO head-of-line barrier blocks later compatible reads", async () => {
    const gate = new ToolGate()
    const first = await gate.enter("read", "first")
    const barrier = gate.enter("bash", "barrier")
    const next = gate.enter("read", "next")
    await expectPending(barrier)
    await expectPending(next)
    gate.leave(first)
    const token = await barrier
    await expectPending(next)
    gate.leave(token)
    gate.leave(await next)
  })

  test("queued readonly tools unlock together after a barrier leaves", async () => {
    const gate = new ToolGate()
    const held = await gate.enter("bash", "held")
    const reads = Promise.all([gate.enter("read", "r1"), gate.enter("grep", "g1"), gate.enter("glob", "gl1")])
    const next = gate.enter("bash", "next")
    await expectPending(reads)
    gate.leave(held)
    const tokens = await reads
    expect(gate.runningCount).toBe(3)
    await expectPending(next)
    tokens.forEach((token) => gate.leave(token))
    gate.leave(await next)
  })

  test("leave is idempotent and unknown tokens are ignored", async () => {
    const gate = new ToolGate()
    const token = await gate.enter("bash", "first")
    gate.leave(token)
    gate.leave(token)
    gate.leave("unknown")
    expect(gate.runningCount).toBe(0)
    expect(gate.queuedCount).toBe(0)
  })

  test("duplicate call ids receive distinct tokens", async () => {
    const gate = new ToolGate()
    const first = await gate.enter("read", "?")
    const second = await gate.enter("read", "?")
    expect(first).not.toBe(second)
    gate.leave(first)
    expect(gate.runningCount).toBe(1)
    gate.leave(second)
  })

  test("already-aborted calls never enter", async () => {
    const gate = new ToolGate()
    const ctrl = new AbortController()
    ctrl.abort()
    expect(
      await gate.enter("write", "cancelled", { signal: ctrl.signal }).catch((error: unknown) => error),
    ).toMatchObject({ name: "AbortError" })
    expect(gate.runningCount).toBe(0)
    expect(gate.queuedCount).toBe(0)
  })

  test("aborting a waiter removes only that queued call", async () => {
    const gate = new ToolGate()
    const held = await gate.enter("bash", "held")
    const ctrl = new AbortController()
    const queued = gate.enter("write", "cancelled", { signal: ctrl.signal })
    const next = gate.enter("read", "next")
    ctrl.abort()
    expect(await queued.catch((error: unknown) => error)).toMatchObject({ name: "AbortError" })
    expect(gate.queuedCount).toBe(1)
    expect(gate.runningCount).toBe(1)
    gate.leave(held)
    gate.leave(await next)
  })

  test("abort after admission holds the slot until execution finishes", async () => {
    const gate = new ToolGate()
    const ctrl = new AbortController()
    const token = await gate.enter("bash", "active", { signal: ctrl.signal })
    ctrl.abort()
    const next = gate.enter("write", "next")
    await expectPending(next)
    expect(gate.runningCount).toBe(1)
    gate.leave(token)
    gate.leave(await next)
  })

  test("aborting a queued barrier admits compatible calls behind it", async () => {
    const gate = new ToolGate()
    const held = await gate.enter("read", "held")
    const ctrl = new AbortController()
    const barrier = gate.enter("bash", "cancelled", { signal: ctrl.signal })
    const next = gate.enter("read", "next")
    ctrl.abort()
    expect(await barrier.catch((error: unknown) => error)).toMatchObject({ name: "AbortError" })
    const token = await next
    expect(gate.runningCount).toBe(2)
    gate.leave(held)
    gate.leave(token)
  })

  test("independent tool batches never share admission", async () => {
    const first = new ToolGate()
    const second = new ToolGate()
    const a = await first.enter("bash", "first")
    const b = await second.enter("write", "second")
    expect(first.runningCount).toBe(1)
    expect(second.runningCount).toBe(1)
    first.leave(a)
    second.leave(b)
  })
})
