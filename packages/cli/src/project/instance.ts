import { GlobalBus } from "@/bus/global"
import { disposeInstance } from "@/effect/instance-registry"
import { makeRuntime } from "@/effect/run-service"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import { iife } from "@/util/iife"
import { Log } from "@/util"
import { withTimeout } from "@/util/timeout"
import { LocalContext } from "../util"
import * as Project from "./project"
import { WorkspaceContext } from "@/control-plane/workspace-context"
import { parse as pathParse } from "path"

export class InstanceBusyError extends Error {
  constructor(directory: string) {
    super(`Instance busy: ${directory}`)
    this.name = "InstanceBusyError"
  }
}

export interface InstanceContext {
  directory: string
  worktree: string
  project: Project.Info
}

type GateState = {
  requests: number
  executions: number
  pending: boolean
  closing?: Promise<void>
  closingEvicting?: boolean
  failed?: boolean
  evicting?: boolean
  requested: number
  applied: number
  lastUsedTick: number
  lastUsedAt: number
}

export interface InstanceEvictionConfig {
  max: number
  minIdleMs: number
  idleTtlMs: number
  sweepIntervalMs?: number
}

const DEFAULT_MAX_INSTANCES = 24
const DEFAULT_MIN_IDLE_MS = 60_000
const DEFAULT_IDLE_TTL_MS = 10 * 60_000

function parseNonNegativeInt(raw: string | undefined, fallback: number, min = 0) {
  if (!raw) return fallback
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value >= min ? value : fallback
}

function defaultEvictionConfig(): InstanceEvictionConfig {
  return {
    max: parseNonNegativeInt(process.env.MIMOCODE_INSTANCE_MAX, DEFAULT_MAX_INSTANCES, 1),
    minIdleMs: parseNonNegativeInt(process.env.MIMOCODE_INSTANCE_MIN_IDLE_MS, DEFAULT_MIN_IDLE_MS, 0),
    idleTtlMs: parseNonNegativeInt(process.env.MIMOCODE_INSTANCE_IDLE_TTL_MS, DEFAULT_IDLE_TTL_MS, 0),
  }
}

const context = LocalContext.create<InstanceContext>("instance")
const cache = new Map<string, Promise<InstanceContext>>()
const gates = new Map<string, GateState>()
let revision = 0
let useTick = 0
let updating: Promise<void> | undefined
let quiescing = false
let evictionConfig: InstanceEvictionConfig = defaultEvictionConfig()
let sweepTimer: ReturnType<typeof setInterval> | undefined
const drainWaiters = new Set<() => void>()
const project = makeRuntime(Project.Service, Project.defaultLayer)
const DIRECTORY_DISPOSE_TIMEOUT = 2_000

function notifyDrain() {
  for (const wake of [...drainWaiters]) wake()
}

function touchGate(state: GateState) {
  state.lastUsedTick = ++useTick
  state.lastUsedAt = Date.now()
}

function gate(directory: string) {
  let value = gates.get(directory)
  if (!value) {
    value = {
      requests: 0,
      executions: 0,
      pending: false,
      requested: revision,
      applied: revision,
      lastUsedTick: ++useTick,
      lastUsedAt: Date.now(),
    }
    gates.set(directory, value)
  }
  return value
}

function hasPendingRefresh(state: GateState): boolean {
  return (
    state.applied < state.requested ||
    (state.pending && !state.evicting) ||
    (Boolean(state.closing) && !state.closingEvicting) ||
    Boolean(state.failed)
  )
}

function activeCacheCount(): number {
  let count = 0
  for (const dir of cache.keys()) {
    if (!gates.get(dir)?.closing) count++
  }
  return count
}

function needsSweepTimer(): boolean {
  if (quiescing || cache.size === 0) return false
  if (evictionConfig.idleTtlMs > 0) return true
  return activeCacheCount() > evictionConfig.max
}

function cleanupGate(directory: string, state: GateState) {
  if (
    gates.get(directory) === state &&
    state.requests === 0 &&
    state.executions === 0 &&
    !state.pending &&
    !state.closing &&
    !state.failed &&
    state.applied >= state.requested &&
    !cache.has(directory)
  ) {
    gates.delete(directory)
  }
  if (!needsSweepTimer()) stopSweepTimer()
}

function isEvictable(directory: string, now: number, requiredIdleMs: number) {
  if (!cache.has(directory)) return false
  const state = gates.get(directory)
  if (!state) return true
  return (
    state.requests === 0 &&
    state.executions === 0 &&
    !state.closing &&
    !state.pending &&
    !state.failed &&
    now - state.lastUsedAt >= requiredIdleMs
  )
}

function evictDirectory(directory: string) {
  const state = gates.get(directory)
  return requestDispose(directory, state ? state.requested : revision, { evicting: true })
}

function evictOverflow(excludeDirectory?: string) {
  if (quiescing || updating) return
  let activeCount = activeCacheCount()
  if (activeCount <= evictionConfig.max) {
    if (!needsSweepTimer()) stopSweepTimer()
    return
  }

  const now = Date.now()
  const candidates: Array<{ directory: string; lastUsedTick: number }> = []
  for (const dir of cache.keys()) {
    if (dir === excludeDirectory) continue
    if (!isEvictable(dir, now, evictionConfig.minIdleMs)) continue
    candidates.push({ directory: dir, lastUsedTick: gates.get(dir)?.lastUsedTick ?? 0 })
  }
  candidates.sort((a, b) => a.lastUsedTick - b.lastUsedTick)

  for (const candidate of candidates) {
    if (activeCount <= evictionConfig.max) break
    evictDirectory(candidate.directory)
    activeCount--
  }
  if (activeCount > evictionConfig.max) {
    // Overflow entries remain in cooldown or active; keep timer armed so overflow drains once idle.
    ensureSweepTimer()
  } else if (!needsSweepTimer()) {
    stopSweepTimer()
  }
}

function sweepIdle() {
  if (quiescing || updating) return
  if (cache.size === 0) {
    stopSweepTimer()
    return
  }
  const now = Date.now()
  if (evictionConfig.idleTtlMs > 0) {
    const ttl = Math.max(evictionConfig.minIdleMs, evictionConfig.idleTtlMs)
    for (const dir of [...cache.keys()]) {
      if (isEvictable(dir, now, ttl)) {
        evictDirectory(dir)
      }
    }
  }
  evictOverflow()
  if (!needsSweepTimer()) stopSweepTimer()
}

function stopSweepTimer() {
  if (sweepTimer !== undefined) {
    clearInterval(sweepTimer)
    sweepTimer = undefined
  }
}

function ensureSweepTimer() {
  if (sweepTimer !== undefined || !needsSweepTimer()) return
  const baseMs =
    evictionConfig.idleTtlMs > 0
      ? evictionConfig.idleTtlMs
      : Math.max(10, evictionConfig.minIdleMs || 60_000)
  const intervalMs =
    evictionConfig.sweepIntervalMs !== undefined
      ? Math.max(1, evictionConfig.sweepIntervalMs)
      : Math.max(10, Math.min(baseMs, 60_000))
  sweepTimer = setInterval(sweepIdle, intervalMs)
  sweepTimer.unref()
}

function schedule(directory: string) {
  const state = gate(directory)
  if (!state.pending || state.closing || state.failed || state.requests || state.executions) return state.closing
  state.pending = false
  const evicting = state.evicting === true
  state.evicting = false
  const current = cache.get(directory)
  if (!current) {
    state.applied = state.requested
    cleanupGate(directory, state)
    return
  }
  const generation = state.requested
  const closing = disposeCached(directory, current)
  state.closing = closing
  state.closingEvicting = evicting
  void closing.then(
    () => {
      state.applied = generation
      state.closing = undefined
      state.closingEvicting = false
      schedule(directory)
      cleanupGate(directory, state)
      notifyDrain()
    },
    (error) => {
      const explicitDisposePending =
        !state.closingEvicting || state.requested > generation || (state.pending && !state.evicting)
      if (evicting && !explicitDisposePending) {
        // Background idle eviction failure must not permanently wedge the directory;
        // drop the cached entry so the next provide() cleanly rebuilds it.
        Log.Default.warn("instance idle eviction failed", { directory, error })
        if (cache.get(directory) === current) cache.delete(directory)
        state.closing = undefined
        state.closingEvicting = false
        cleanupGate(directory, state)
        notifyDrain()
        return
      }
      Log.Default.warn("instance dispose failed", { directory, error })
      state.closing = undefined
      state.closingEvicting = false
      state.pending = true
      state.failed = true
      evictOverflow()
      ensureSweepTimer()
      notifyDrain()
    },
  )
  return closing
}

function requestDispose(directory: string, generation = ++revision, opts?: { evicting?: boolean }) {
  const state = gate(directory)
  if (state.failed && !state.closing) {
    state.closingEvicting = false
    state.failed = false
  }
  if (opts?.evicting) {
    if (!state.pending && !state.closing) state.evicting = true
  } else {
    state.evicting = false
    state.closingEvicting = false
  }
  state.requested = generation
  state.pending = true
  return schedule(directory)
}

const FORBIDDEN_PREFIXES = [
  "/etc",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/private/etc",
] as const

function assertSafeDirectory(directory: string): void {
  const resolved = AppFileSystem.resolve(directory)
  if (resolved === pathParse(resolved).root) {
    throw new Error("Access denied: filesystem root is not a valid project directory")
  }
  if (process.platform !== "win32") {
    for (const prefix of FORBIDDEN_PREFIXES) {
      if (resolved === prefix || resolved.startsWith(`${prefix}/`)) {
        throw new Error("Access denied: target is a protected system directory")
      }
    }
  }
}

function boot(input: { directory: string; init?: () => Promise<any>; worktree?: string; project?: Project.Info }) {
  return iife(async () => {
    const ctx =
      input.project && input.worktree
        ? {
            directory: input.directory,
            worktree: input.worktree,
            project: input.project,
          }
        : await project
            .runPromise((svc) => svc.fromDirectory(input.directory))
            .then(({ project, sandbox }) => ({
              directory: input.directory,
              worktree: sandbox,
              project,
            }))
    await context.provide(ctx, async () => {
      await input.init?.()
    })
    return ctx
  })
}

function track(directory: string, next: Promise<InstanceContext>) {
  const task = next.catch((error) => {
    if (cache.get(directory) === task) cache.delete(directory)
    const state = gates.get(directory)
    if (state) cleanupGate(directory, state)
    throw error
  })
  cache.set(directory, task)
  touchGate(gate(directory))
  ensureSweepTimer()
  return task
}

function enter(directory: string) {
  const state = gate(directory)
  state.requests++
  touchGate(state)
}

function leave(directory: string) {
  const state = gate(directory)
  state.requests--
  touchGate(state)
  schedule(directory)
  evictOverflow()
  cleanupGate(directory, state)
  notifyDrain()
}

async function disposeCached(directory: string, current: Promise<InstanceContext>) {
  const ctx = await current.catch(() => undefined)
  if (!ctx || cache.get(directory) !== current) return

  Log.Default.info("disposing instance", { directory })
  const uh = await import("@/session/prompt/uncommitted-hint").catch(() => undefined)
  const finishHintDispose = uh?.beginHintStateDisposeForDirectory(directory)
  try {
    await context.provide(ctx, () => disposeInstance(directory))
  } finally {
    finishHintDispose?.()
  }
  if (cache.get(directory) === current) cache.delete(directory)

  GlobalBus.emit("event", {
    directory,
    project: ctx.project.id,
    workspace: WorkspaceContext.workspaceID,
    payload: {
      type: "server.instance.disposed",
      properties: {
        directory,
      },
    },
  })
}

export const Instance = {
  async provide<R>(input: { directory: string; init?: () => Promise<any>; expected?: InstanceContext; fn: () => R }): Promise<R> {
    const directory = AppFileSystem.resolve(input.directory)
    assertSafeDirectory(directory)
    for (;;) {
      if (quiescing) throw new InstanceBusyError(directory)
      if (updating) { await updating.catch(() => undefined); continue }
      const existingGate = gates.get(directory)
      if (existingGate?.failed) throw new InstanceBusyError(directory)
      const closing = existingGate?.closing
      if (closing) {
        if (input.expected) throw new InstanceBusyError(directory)
        await closing.catch(() => undefined)
        continue
      }
      enter(directory)
      break
    }
    try {
      let existing = cache.get(directory)
      if (input.expected && !existing) throw new InstanceBusyError(directory)
      if (!existing) {
        Log.Default.info("creating instance", { directory })
        existing = track(directory, boot({ directory, init: input.init }))
        evictOverflow(directory)
      }
      const ctx = await existing
      if (input.expected && ctx !== input.expected) throw new InstanceBusyError(directory)
      return await context.provide(ctx, async () => input.fn())
    } finally {
      leave(directory)
    }
  },
  get current() {
    return context.use()
  },
  get directory() {
    return context.use().directory
  },
  get worktree() {
    return context.use().worktree
  },
  get project() {
    return context.use().project
  },
  claim(input: string) {
    const directory = AppFileSystem.resolve(input)
    const existing = gates.get(directory)
    if (quiescing || updating || existing?.closing || existing?.failed) throw new InstanceBusyError(directory)
    const state = gate(directory)
    state.executions++
    touchGate(state)
    let released = false
    return () => {
      if (released) return
      released = true
      state.executions--
      touchGate(state)
      schedule(directory)
      evictOverflow()
      cleanupGate(directory, state)
      notifyDrain()
    }
  },
  refreshStatus(input?: string) {
    if (!input) {
      const states = [...gates.values()]
      const pending = states.some(hasPendingRefresh)
      return {
        state: pending ? "pending" as const : "applied" as const,
        requested: revision,
        applied: pending ? Math.min(...states.map((state) => state.applied)) : revision,
      }
    }
    const state = gates.get(AppFileSystem.resolve(input))
    if (!state) {
      return {
        state: "applied" as const,
        requested: revision,
        applied: revision,
      }
    }
    return {
      state: hasPendingRefresh(state) ? "pending" as const : "applied" as const,
      requested: state.requested,
      applied: state.applied,
    }
  },
  configureEviction(opts?: Partial<InstanceEvictionConfig>) {
    evictionConfig = opts ? { ...defaultEvictionConfig(), ...opts } : defaultEvictionConfig()
    stopSweepTimer()
    ensureSweepTimer()
  },
  stats() {
    return {
      cached: cache.size,
      gates: gates.size,
    }
  },

  /**
   * Check if a path is within the project boundary.
   * Returns true if path is inside Instance.directory OR Instance.worktree.
   * Paths within the worktree but outside the working directory should not trigger external_directory permission.
   */
  containsPath(filepath: string, ctx?: InstanceContext) {
    const instance = ctx ?? Instance
    if (AppFileSystem.contains(instance.directory, filepath)) return true
    // Non-git projects set worktree to "/" which would match ANY absolute path.
    // Skip worktree check in this case to preserve external_directory permissions.
    if (instance.worktree === "/") return false
    return AppFileSystem.contains(instance.worktree, filepath)
  },
  /**
   * Captures the current instance ALS context and returns a wrapper that
   * restores it when called. Use this for callbacks that fire outside the
   * instance async context (native addons, event emitters, timers, etc.).
   */
  bind<F extends (...args: any[]) => any>(fn: F): F {
    const ctx = context.use()
    return ((...args: any[]) => context.provide(ctx, () => fn(...args))) as F
  },
  /**
   * Run a synchronous function within the given instance context ALS.
   * Use this to bridge from Effect (where InstanceRef carries context)
   * back to sync code that reads Instance.directory from ALS.
   */
  restore<R>(ctx: InstanceContext, fn: () => R): R {
    return context.provide(ctx, fn)
  },
  async reload(input: { directory: string; init?: () => Promise<any>; project?: Project.Info; worktree?: string }) {
    const directory = AppFileSystem.resolve(input.directory)
    assertSafeDirectory(directory)
    const ownRequest = (() => {
      try {
        return Instance.directory === directory ? 1 : 0
      } catch (error) {
        if (!(error instanceof LocalContext.NotFound)) throw error
        return 0
      }
    })()
    const existing = gates.get(directory)
    if (
      quiescing ||
      updating ||
      existing?.executions ||
      existing?.closing ||
      existing?.pending ||
      existing?.failed ||
      (existing?.requests ?? 0) > ownRequest
    ) {
      throw new InstanceBusyError(directory)
    }
    const state = gate(directory)
    const generation = state.requested
    const current = cache.get(directory)
    // Cover both disposeCached and boot with one closing promise so concurrent provide()
    // suspends cleanly instead of spinning on an already-resolved dispose promise.
    const reloadGate = Promise.withResolvers<void>()
    state.closing = reloadGate.promise
    state.closingEvicting = false
    try {
      if (current) await disposeCached(directory, current)
      const next = track(directory, boot({ ...input, directory }))
      const ctx = await next
      state.applied = generation
      return ctx
    } catch (error) {
      state.pending = true
      state.failed = true
      throw error
    } finally {
      state.closing = undefined
      state.closingEvicting = false
      reloadGate.resolve()
      schedule(directory)
      evictOverflow(directory)
      ensureSweepTimer()
      cleanupGate(directory, state)
      notifyDrain()
    }
  },
  /** Update instance-owned resources without disposing their execution or observation scopes.
   * Admission is held until the callback commits or fails; unknown/busy gates defer the update.
   */
  async updateIdle(fn: (contexts: readonly InstanceContext[]) => Promise<void>): Promise<boolean> {
    if (
      updating ||
      quiescing ||
      [...gates.values()].some(
        (state) =>
          state.requests ||
          state.executions ||
          (state.closing && !state.closingEvicting) ||
          (state.pending && !state.evicting) ||
          state.failed,
      )
    ) {
      return false
    }
    const current: Promise<InstanceContext>[] = []
    for (const [dir, entry] of cache.entries()) {
      if (gates.get(dir)?.closingEvicting) continue
      current.push(entry)
    }
    const task = Promise.resolve().then(async () => fn(await Promise.all(current)))
    updating = task
    try {
      await task
      return true
    } finally {
      if (updating === task) updating = undefined
    }
  },
  async disposeDirectory(input: string) {
    const directory = AppFileSystem.resolve(input)
    assertSafeDirectory(directory)
    if (quiescing) throw new InstanceBusyError(directory)
    while (updating) await updating.catch(() => undefined)
    if (quiescing) throw new InstanceBusyError(directory)
    const closing = requestDispose(directory)
    if (!closing) return
    await withTimeout(closing, DIRECTORY_DISPOSE_TIMEOUT).catch((error) => {
      Log.Default.warn("instance dispose still running", { directory, error })
    })
  },
  async dispose() {
    await Instance.disposeDirectory(Instance.directory)
  },
  async disposeAll() {
    if (quiescing) return
    stopSweepTimer()
    while (updating) await updating.catch(() => undefined)
    if (quiescing) return
    const generation = ++revision
    const directories = new Set([...cache.keys(), ...gates.keys()])
    const closings = [...directories].map((directory) => requestDispose(directory, generation)).filter((value): value is Promise<void> => !!value)
    try {
      await Promise.all(closings.map((closing) =>
        withTimeout(closing, DIRECTORY_DISPOSE_TIMEOUT).catch((error) => {
          Log.Default.warn("instance dispose still running", { error })
        }),
      ))
    } finally {
      if (cache.size > 0 && !quiescing) {
        evictOverflow()
        ensureSweepTimer()
      }
    }
  },
  /**
   * Block new admissions, wait until every active request/execution drains to zero, and dispose
   * all cached instances. Rejects (and lifts admission block) on timeout or disposal failure.
   */
  async quiesce(opts?: { timeoutMs?: number }): Promise<void> {
    stopSweepTimer()
    const timeoutMs = opts?.timeoutMs ?? 15_000
    quiescing = true
    try {
      const deadline = Date.now() + timeoutMs
      while (updating || [...gates.values()].some((state) => state.requests > 0 || state.executions > 0 || state.closing)) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          const busy = [...gates.entries()]
            .filter(([, state]) => state.requests > 0 || state.executions > 0 || state.closing)
            .map(([dir, state]) => `${dir}(req=${state.requests},exec=${state.executions},closing=${!!state.closing})`)
          throw new Error(`engine instances did not drain within ${timeoutMs}ms: ${busy.join(", ") || "updating"}`)
        }
        await new Promise<void>((resolve) => {
          const onWake = () => {
            clearTimeout(timer)
            drainWaiters.delete(onWake)
            resolve()
          }
          const timer = setTimeout(onWake, Math.min(remaining, 100))
          drainWaiters.add(onWake)
        })
      }
      const directories = [...new Set([...cache.keys(), ...gates.keys()])]
      for (const directory of directories) {
        const current = cache.get(directory)
        if (!current) {
          const stale = gates.get(directory)
          if (stale && stale.requests === 0 && stale.executions === 0 && !stale.closing) {
            stale.pending = false
            stale.evicting = false
            stale.failed = false
            stale.applied = stale.requested
            cleanupGate(directory, stale)
          }
          continue
        }
        const state = gate(directory)
        const existingClosing = state.closing
        let closing: Promise<void>
        if (existingClosing) {
          state.closingEvicting = false
          closing = existingClosing
        } else {
          const generation = state.requested
          state.pending = false
          state.evicting = false
          state.failed = false
          const rawClosing = disposeCached(directory, current)
          // Single source of truth for settlement: both normal completion and post-timeout late
          // settlement update gate state identically (matching schedule()), preventing stranded
          // pending/orphan gates on timeout (B1) and preserving failed fail-closed semantics (B2).
          closing = rawClosing.then(
            () => {
              state.applied = Math.max(state.applied, generation)
              state.failed = false
              if (state.closing === closing) {
                state.closing = undefined
                state.closingEvicting = false
              }
              schedule(directory)
              cleanupGate(directory, state)
              notifyDrain()
            },
            (error) => {
              Log.Default.warn("instance dispose failed during quiesce", { directory, error })
              if (state.closing === closing) {
                state.closing = undefined
                state.closingEvicting = false
              }
              state.pending = true
              state.failed = true
              evictOverflow()
              ensureSweepTimer()
              notifyDrain()
              throw error
            },
          )
          // Prevent unhandledRejection if `withTimeout` times out before `closing` rejects.
          void closing.catch(() => {})
          state.closing = closing
          state.closingEvicting = false
        }
        const remaining = Math.max(100, deadline - Date.now())
        await withTimeout(closing, remaining)
        if (existingClosing) {
          state.pending = false
          state.failed = false
          state.applied = state.requested
          if (state.closing === closing) {
            state.closing = undefined
            state.closingEvicting = false
          }
          cleanupGate(directory, state)
          notifyDrain()
        }
      }
      if ([...gates.values()].some((state) => state.requests > 0 || state.executions > 0)) {
        throw new Error("engine instances became busy during quiesce")
      }
    } catch (error) {
      quiescing = false
      evictOverflow()
      ensureSweepTimer()
      throw error
    }
  },
  resumeAdmission() {
    quiescing = false
    evictOverflow()
    ensureSweepTimer()
  },
}
