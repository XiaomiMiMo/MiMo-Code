import { toolPresentationProgress } from "./tool-progress"
import { elicitationRecorder, toolMessageID } from "./tool-context"
import { dynamicTool, type Tool, type JSONSchema7 } from "ai"
import { childProcessEnv } from "@/util/child-process-env"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { randomBytes } from "node:crypto"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import {
  CallToolResultSchema,
  type Tool as MCPToolDef,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js"
import { Config } from "../config"
import { ConfigMCP } from "../config/mcp"
import { Log, ToolCompat } from "../util"
import { RecoverableError } from "@/tool/recoverable"
import { NamedError } from "@mimo-ai/shared/util/error"
import z from "zod/v4"
import { Installation } from "../installation"
import { InstallationVersion } from "../installation/version"
import { withTimeout } from "@/util/timeout"
import { ObservingStdioTransport } from "./stdio-transport"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import { McpOAuthCallback } from "./oauth-callback"
import { BusEvent } from "../bus/bus-event"
import { Bus } from "@/bus"
import { TuiEvent } from "@/cli/cmd/tui/event"
import { Deferred, Effect, Exit, Layer, Option, Context, Stream, Semaphore } from "effect"
import {
  McpOAuth,
  enabled as allowsOAuth,
  LoginRequired,
  type LoginOptions,
  type PreparedAuth,
  type Registration,
} from "./remote-oauth"
import { HostMcp } from "./host"
import { ManagedClient } from "./managed-client"
import { EffectBridge } from "@/effect"
import { InstanceState } from "@/effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import { McpSampling } from "./sampling"
import { McpElicitation } from "./elicitation"
import { SessionID } from "@/session/schema"

const log = Log.create({ service: "mcp" })
const DEFAULT_TIMEOUT = 30_000
/** How long `MCP.tools()` waits for startup connections before returning what is ready. */
const FIRST_TURN_WAIT = 3_000

/**
 * Host entries fully replace the user record for that name. When the host omits
 * sampling, default to ask rather than silently inheriting the covered user field.
 * Exported for unit tests that pin the same-snapshot ownership binding.
 */
export function hostEffectiveSampling(mcp: ConfigMCP.Info | undefined, hostOwned: boolean) {
  if (!mcp) return undefined
  if (hostOwned) return mcp.sampling ?? ("ask" as const)
  return mcp.sampling
}

export const Resource = z
  .object({
    name: z.string(),
    uri: z.string(),
    description: z.string().optional(),
    mimeType: z.string().optional(),
    client: z.string(),
  })
  .meta({ ref: "McpResource" })
export type Resource = z.infer<typeof Resource>

export const ToolsChanged = BusEvent.define(
  "mcp.tools.changed",
  z.object({
    server: z.string(),
  }),
)

export const BrowserOpenFailed = BusEvent.define(
  "mcp.browser.open.failed",
  z.object({
    mcpName: z.string(),
    url: z.string(),
  }),
)

export const OAuthExpired = BusEvent.define(
  "mcp.oauth.expired",
  z.object({
    sessionId: z.string(),
    server: z.string(),
  }),
)

export const Failed = NamedError.create(
  "MCPFailed",
  z.object({
    name: z.string(),
  }),
)

type MCPClient = ManagedClient

export const TURN_LIFECYCLE_CAPABILITY = "com.xiaomi.mimo/turn-lifecycle"
export const TURN_LIFECYCLE_NOTIFICATION = `notifications/${TURN_LIFECYCLE_CAPABILITY}`
export const TURN_LIFECYCLE_VERSION = 1
export const TURN_LIFECYCLE_NOTIFICATION_TIMEOUT = 1_000
// A send that has already outlived the per-turn budget can never be useful to wait
// on again, so later turns abandon it instead of queueing behind it forever.
export const TURN_LIFECYCLE_STUCK_TIMEOUT = TURN_LIFECYCLE_NOTIFICATION_TIMEOUT

/**
 * Capabilities MiMoCode declares in `initialize`. Exported so tests assert on the
 * SAME object the client is constructed with rather than a copy that could drift.
 */
export const CLIENT_OPTIONS = {
  capabilities: {
    // Declared because we register a `sampling/createMessage` request handler
    // below; the SDK's assertRequestHandlerCapability refuses the registration
    // without it. Intentionally an empty object: `sampling.tools` and
    // `sampling.context` are NOT implemented, and declaring them would invite
    // servers to send `tools`/`includeContext` payloads we would have to reject.
    sampling: {},
    elicitation: { form: {} },
    experimental: {
      [TURN_LIFECYCLE_CAPABILITY]: { version: TURN_LIFECYCLE_VERSION },
    },
  },
}

interface PendingTurnLifecycleNotification {
  readonly promise: Promise<void>
  readonly waiters: Set<() => void>
  readonly startedAt: number
}

const pendingTurnLifecycleNotifications = new WeakMap<Client, PendingTurnLifecycleNotification>()

export interface TurnContext {
  [key: string]: unknown
  sessionId: string
  turnId: string
  actorId?: string
}

// The same context object is used throughout a runLoop and its finalizer.
// Keep every generation used by that turn, including between model/tool calls.
const turnClients = new WeakMap<TurnContext, Map<MCPClient, { name: string; release: () => void }>>()

export type TurnStatus = "completed" | "cancelled" | "error"

function supportsTurnLifecycle(client: Client) {
  const capability = client.getServerCapabilities()?.experimental?.[TURN_LIFECYCLE_CAPABILITY]
  return (
    typeof capability === "object" &&
    capability !== null &&
    "version" in capability &&
    capability.version === TURN_LIFECYCLE_VERSION
  )
}

function startTurnLifecycleNotification(client: Client, context: TurnContext, status: TurnStatus) {
  if (pendingTurnLifecycleNotifications.has(client)) return undefined
  const promise = Promise.resolve().then(() =>
    client.notification({
      method: TURN_LIFECYCLE_NOTIFICATION,
      params: { ...context, status },
    } as Parameters<Client["notification"]>[0]),
  )
  const notification: PendingTurnLifecycleNotification = { promise, waiters: new Set(), startedAt: Date.now() }
  pendingTurnLifecycleNotifications.set(client, notification)
  const clear = () => {
    if (pendingTurnLifecycleNotifications.get(client) === notification) {
      pendingTurnLifecycleNotifications.delete(client)
    }
    const waiters = [...notification.waiters]
    notification.waiters.clear()
    for (const waiter of waiters) waiter()
  }
  // Attached at creation so an orphaned send's eventual rejection is always swallowed.
  void promise.then(clear, clear)
  return notification
}

// A send that outlives the per-turn budget is treated as stuck: drop it from the
// pending map so the next turn sends immediately instead of paying the timeout
// forever. The orphaned promise is never awaited again; its settlement still runs
// `clear`, which no-ops because the map entry has been replaced.
function releaseStuckTurnLifecycleNotification(
  client: Client,
  notification: PendingTurnLifecycleNotification,
  clientName: string,
) {
  if (pendingTurnLifecycleNotifications.get(client) !== notification) return
  pendingTurnLifecycleNotifications.delete(client)
  log.warn("abandoning stuck MCP turn lifecycle notification", {
    clientName,
    elapsed: Date.now() - notification.startedAt,
  })
  const waiters = [...notification.waiters]
  notification.waiters.clear()
  for (const waiter of waiters) waiter()
}

function waitForTurnLifecycleNotification(client: Client, notification: PendingTurnLifecycleNotification) {
  return Effect.tryPromise({
    try: (signal) =>
      new Promise<void>((resolve, reject) => {
        let done = false
        const cleanup = () => {
          notification.waiters.delete(onSettled)
          signal.removeEventListener("abort", onAbort)
        }
        const finish = (complete: () => void) => {
          if (done) return
          done = true
          cleanup()
          complete()
        }
        const onSettled = () => finish(resolve)
        const onAbort = () =>
          finish(() => reject(signal.reason instanceof Error ? signal.reason : new Error("Lifecycle wait aborted")))

        notification.waiters.add(onSettled)
        signal.addEventListener("abort", onAbort, { once: true })

        if (signal.aborted) onAbort()
        else if (pendingTurnLifecycleNotifications.get(client) !== notification) onSettled()
      }),
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })
}

function sendTurnLifecycleNotification(client: Client, context: TurnContext, status: TurnStatus, clientName: string) {
  return Effect.gen(function* () {
    while (true) {
      const pending = pendingTurnLifecycleNotifications.get(client)
      if (pending) {
        if (Date.now() - pending.startedAt >= TURN_LIFECYCLE_STUCK_TIMEOUT) {
          releaseStuckTurnLifecycleNotification(client, pending, clientName)
          continue
        }
        yield* waitForTurnLifecycleNotification(client, pending)
        continue
      }

      const notification = startTurnLifecycleNotification(client, context, status)
      if (!notification) continue
      return yield* Effect.tryPromise({
        try: () => notification.promise,
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
    }
  })
}

export function notifyTurnLifecycle(clients: Record<string, Client>, context: TurnContext, status: TurnStatus) {
  const retained = turnClients.get(context)
  return Effect.forEach(
    retained ? [...retained].map(([client, entry]) => [entry.name, client] as const) : Object.entries(clients),
    ([clientName, client]) => {
      if (!supportsTurnLifecycle(client)) return Effect.void
      return sendTurnLifecycleNotification(client, context, status, clientName).pipe(
        Effect.timeout(TURN_LIFECYCLE_NOTIFICATION_TIMEOUT),
        Effect.tapError((error) =>
          Effect.sync(() => log.warn("failed to notify MCP turn lifecycle", { clientName, status, error })),
        ),
        Effect.ignore,
      )
    },
    { concurrency: "unbounded", discard: true },
  ).pipe(Effect.ensuring(releaseTurnClients(context)))
}

/** Also used by the outer run finalizer if post-session bookkeeping fails. */
export function releaseTurnClients(context: TurnContext) {
  return Effect.sync(() => {
    const retained = turnClients.get(context)
    turnClients.delete(context)
    for (const entry of retained?.values() ?? []) entry.release()
  })
}

export const Status = z
  .discriminatedUnion("status", [
    z
      .object({
        status: z.literal("connected"),
        oauth: z.boolean().optional(),
      })
      .meta({
        ref: "MCPStatusConnected",
      }),
    z
      .object({
        status: z.literal("disabled"),
      })
      .meta({
        ref: "MCPStatusDisabled",
      }),
    z
      .object({
        status: z.literal("pending"),
      })
      .meta({
        ref: "MCPStatusPending",
      }),
    z
      .object({
        status: z.literal("failed"),
        error: z.string(),
      })
      .meta({
        ref: "MCPStatusFailed",
      }),
    z
      .object({
        status: z.literal("needs_auth"),
        expired: z.boolean().optional(),
      })
      .meta({
        ref: "MCPStatusNeedsAuth",
      }),
    z
      .object({
        status: z.literal("needs_client_registration"),
        error: z.string(),
      })
      .meta({
        ref: "MCPStatusNeedsClientRegistration",
      }),
  ])
  .meta({
    ref: "MCPStatus",
  })
export type Status = z.infer<typeof Status>

// Store prepared OAuth attempts to allow finishing manual 2-step auth.
// Prepared attempt + host revision form one pending-attempt record (R007).
type PendingOAuthAttempt = {
  prepared: PreparedAuth
  hostRevision?: string
  fromHost: boolean
  interactive?: boolean
  finishing?: boolean
}
const pendingOAuthAttempts = new Map<string, PendingOAuthAttempt>()

function releasePendingAttempt(attempt: PendingOAuthAttempt | undefined): void {
  if (!attempt) return
  void attempt.prepared.releaseCallback?.().catch(() => {})
}

async function clearPendingOAuthAttempt(name: string): Promise<void> {
  const pending = pendingOAuthAttempts.get(name)
  pendingOAuthAttempts.delete(name)
  McpOAuthCallback.cancelPending(name)
  if (pending) {
    await pending.prepared.releaseCallback?.().catch(() => {})
  }
}

McpOAuth.onReset(async () => {
  const entries = [...pendingOAuthAttempts.entries()]
  pendingOAuthAttempts.clear()
  for (const [name, attempt] of entries) {
    McpOAuthCallback.cancelPending(name)
    await attempt.prepared.releaseCallback?.().catch(() => {})
  }
})

/** Current in-flight OAuth phase across both 1-step `authenticate()` and interactive 2-step `startAuth()`. */
export function pendingAuth(name: string): "starting" | "waiting" | undefined {
  const active = McpOAuth.current().pending(name)
  if (active) return active
  const attempt = pendingOAuthAttempts.get(name)
  return attempt?.interactive && !attempt.finishing ? "waiting" : undefined
}

/** Reopen the browser authorization URL for an in-flight 1-step or interactive 2-step OAuth login. */
export async function reopenAuth(name: string): Promise<boolean> {
  if (McpOAuth.current().pending(name)) return McpOAuth.current().reopen(name)
  const attempt = pendingOAuthAttempts.get(name)
  if (!attempt?.interactive || attempt.finishing) return false
  return McpOAuth.current().openUrl(name, attempt.prepared.authorizationUrl.href)
}

/** Cancel any in-flight 1-step or 2-step OAuth login and release its callback lease. */
export async function cancelAuth(name: string): Promise<void> {
  McpOAuth.current().cancel(name)
  await clearPendingOAuthAttempt(name)
}

/**
 * Publish a pending OAuth attempt only when it still matches the live host
 * generation. A current host attempt always replaces a stale one; a stale late
 * Unauthorized never registers over (or into) a slot reserved for the live host.
 * Returns true if registered, false if discarded.
 */
function publishPendingOAuthAttempt(key: string, attempt: PendingOAuthAttempt): boolean {
  const currentRev = HostMcp.revisionOf(key)
  if (attempt.fromHost && attempt.hostRevision != null) {
    if (attempt.hostRevision !== currentRev) {
      releasePendingAttempt(attempt)
      return false
    }
    const previous = pendingOAuthAttempts.get(key)
    pendingOAuthAttempts.set(key, attempt)
    if (previous && previous !== attempt) {
      McpOAuthCallback.cancelPending(key)
      releasePendingAttempt(previous)
    }
    return true
  }
  const existing = pendingOAuthAttempts.get(key)
  const existingIsCurrentHost =
    !!existing?.fromHost && existing.hostRevision != null && existing.hostRevision === currentRev
  if (!existingIsCurrentHost) {
    pendingOAuthAttempts.set(key, attempt)
    if (existing && existing !== attempt) {
      McpOAuthCallback.cancelPending(key)
      releasePendingAttempt(existing)
    }
    return true
  }
  releasePendingAttempt(attempt)
  return false
}

type TransportWithAuth = StreamableHTTPClientTransport | SSEClientTransport

// Prompt cache types
type PromptInfo = Awaited<ReturnType<MCPClient["listPrompts"]>>["prompts"][number]
type ResourceInfo = Awaited<ReturnType<MCPClient["listResources"]>>["resources"][number]
type McpEntry = NonNullable<Config.Info["mcp"]>[string]

function isMcpConfigured(entry: McpEntry): entry is ConfigMCP.Info {
  return typeof entry === "object" && entry !== null && "type" in entry
}

const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_")

// Attribute failed tool calls and transport LoginRequired errors to the retained client.
const grantGenerations = new WeakMap<MCPClient, string>()
const onToolFailure = new WeakMap<MCPClient, (session: string) => void>()
const clientLoginRefs = new WeakMap<MCPClient, { current: LoginRequired | undefined }>()

export function convertMcpTool(mcpTool: MCPToolDef, client: MCPClient, timeout?: number, context?: TurnContext): Tool {
  const inputSchema = mcpTool.inputSchema

  // Spread first, then override type to ensure it's always "object"
  const schema: JSONSchema7 = {
    ...(inputSchema as JSONSchema7),
    type: "object",
    properties: (inputSchema.properties ?? {}) as JSONSchema7["properties"],
    additionalProperties: false,
  }

  return dynamicTool({
    description: mcpTool.description ?? "",
    inputSchema: ToolCompat.toolJsonSchema(schema),
    execute: async (args: unknown, options) => {
      let validatedArgs: Record<string, unknown>
      if (args === undefined) {
        validatedArgs = {}
      } else {
        const checked = ToolCompat.validateObjectToolInput(args)
        if (!checked.success) {
          throw new RecoverableError(`Invalid arguments for MCP tool "${mcpTool.name}": ${checked.error.message}`)
        }
        validatedArgs = checked.value
      }
      // `callId` lets a server name this call when it sends a request back
      // (elicitation) while the call is in flight.
      const metadata =
        context && supportsTurnLifecycle(client)
          ? { _meta: { [TURN_LIFECYCLE_CAPABILITY]: { ...context, callId: options.toolCallId } } }
          : {}
      // Recorded before the call so a `sampling/createMessage` arriving WHILE
      // this call is in flight can address its approval prompt at this session.
      if (context) McpSampling.setActiveSession(client, SessionID.make(context.sessionId))
      const progress = toolPresentationProgress(options.experimental_context)
      const record = elicitationRecorder(options.experimental_context)
      const finish = McpElicitation.beginCall(client, context?.sessionId, options.abortSignal, {
        turnID: context?.turnId,
        callID: options.toolCallId,
        messageID: toolMessageID(options.experimental_context),
        ...(record ? { record } : {}),
      })
      try {
        return await client.callTool(
          {
            name: mcpTool.name,
            arguments: validatedArgs,
            ...metadata,
          },
          CallToolResultSchema,
          {
            resetTimeoutOnProgress: true,
            onprogress: progress.update,
            signal: options.abortSignal,
            timeout,
          },
        )
      } catch (error) {
        if (context?.sessionId) onToolFailure.get(client)?.(context.sessionId)
        throw error
      } finally {
        finish()
        await progress.drain()
      }
    },
  })
}

function defs(key: string, client: MCPClient, timeout?: number) {
  return Effect.tryPromise({
    try: () => withTimeout(client.listTools(), timeout ?? DEFAULT_TIMEOUT),
    catch: (err) => (err instanceof Error ? err : new Error(String(err))),
  }).pipe(
    Effect.map((result) => result.tools),
    Effect.catch((err) => {
      log.error("failed to get tools from client", { key, error: err })
      return Effect.succeed(undefined)
    }),
  )
}

function fetchFromClient<T extends { name: string }>(
  clientName: string,
  client: Client,
  listFn: (c: Client) => Promise<T[]>,
  label: string,
) {
  return Effect.tryPromise({
    try: () => listFn(client),
    catch: (e: any) => {
      log.error(`failed to get ${label}`, { clientName, error: e.message })
      return e
    },
  }).pipe(
    Effect.map((items) => {
      const out: Record<string, T & { client: string }> = {}
      const sanitizedClient = sanitize(clientName)
      for (const item of items) {
        out[sanitizedClient + ":" + sanitize(item.name)] = { ...item, client: clientName }
      }
      return out
    }),
    Effect.orElseSucceed(() => undefined),
  )
}

interface CreateResult {
  mcpClient?: MCPClient
  status: Status
  defs?: MCPToolDef[]
}

// --- Effect Service ---

interface State {
  added: Record<string, ConfigMCP.Info>
  addedBase: Record<string, string | undefined>
  incidents: Map<string, string[]>
  host: Record<string, string>
  hostEntries: Record<string, ConfigMCP.Info>
  hostRetryAt: Record<string, number>
  retired: Set<MCPClient>
  refresh: Semaphore.Semaphore
  status: Record<string, Status>
  clients: Record<string, MCPClient>
  defs: Record<string, MCPToolDef[]>
  /** Completes once every startup connection attempt has finished (success or not). */
  settled: Deferred.Deferred<void>
}

export interface Interface {
  readonly status: () => Effect.Effect<Record<string, Status>>
  readonly clients: (context?: TurnContext) => Effect.Effect<Record<string, MCPClient>>
  readonly tools: (context?: TurnContext) => Effect.Effect<Record<string, Tool>>
  /** Optional non-blocking connect snapshot for reminders/search diagnostics. Never awaits `settled`. */
  readonly readiness?: () => Effect.Effect<{
    configured: boolean
    servers: Array<{
      name: string
      status: Status["status"]
      toolCount?: number
      error?: string
      tools?: Array<{ name: string; description: string }>
    }>
  }>
  readonly prompts: () => Effect.Effect<Record<string, PromptInfo & { client: string }>>
  readonly resources: () => Effect.Effect<Record<string, ResourceInfo & { client: string }>>
  readonly add: (name: string, mcp: ConfigMCP.Info) => Effect.Effect<{ status: Record<string, Status> | Status }>
  readonly connect: (name: string) => Effect.Effect<void>
  readonly disconnect: (name: string) => Effect.Effect<void>
  readonly getPrompt: (
    clientName: string,
    name: string,
    args?: Record<string, string>,
  ) => Effect.Effect<Awaited<ReturnType<MCPClient["getPrompt"]>> | undefined>
  readonly readResource: (
    clientName: string,
    resourceUri: string,
  ) => Effect.Effect<Awaited<ReturnType<MCPClient["readResource"]>> | undefined>
  readonly startAuth: (mcpName: string, mode?: Registration) => Effect.Effect<{ authorizationUrl: string; oauthState: string }>
  readonly serverTools?: (name: string) => Effect.Effect<{ name: string; description?: string }[] | undefined>
  readonly oauthTools?: (name: string) => Effect.Effect<{ name: string; description?: string }[] | undefined>
  readonly oauthIncident?: (session: string, dismiss?: string | true) => Effect.Effect<string | undefined>
  readonly oauthIncidents?: (session: string, dismiss?: string | true) => Effect.Effect<string[]>
  readonly authenticate: (
    mcpName: string,
    mode?: Registration,
    opts?: Pick<LoginOptions, "noBrowser">,
  ) => Effect.Effect<Status>
  readonly finishAuth: (mcpName: string, authorizationCode: string) => Effect.Effect<Status>
  readonly removeAuth: (mcpName: string) => Effect.Effect<void>
  readonly supportsOAuth: (mcpName: string) => Effect.Effect<boolean>
  readonly hasStoredTokens: (mcpName: string) => Effect.Effect<boolean>
  readonly getAuthStatus: (mcpName: string) => Effect.Effect<AuthStatus>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MCP") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const bus = yield* Bus.Service
    const createClient = () => new ManagedClient({ name: "mimocode", version: InstallationVersion }, CLIENT_OPTIONS)

    type Transport = ObservingStdioTransport | StreamableHTTPClientTransport | SSEClientTransport

    /**
     * Connect a client via the given transport with resource safety:
     * on failure the transport is closed; on success the caller owns it.
     */
    const connectTransport = (transport: Transport, timeout: number) =>
      Effect.acquireUseRelease(
        Effect.succeed(transport),
        (t) =>
          Effect.tryPromise({
            try: () => {
              const client = createClient()
              return withTimeout(client.connect(t), timeout).then(() => client)
            },
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          }),
        (t, exit) => (Exit.isFailure(exit) ? Effect.tryPromise(() => t.close()).pipe(Effect.ignore) : Effect.void),
      )

    const DISABLED_RESULT: CreateResult = { status: { status: "disabled" } }

    const connectRemote = Effect.fn("MCP.connectRemote")(function* (
      key: string,
      mcp: ConfigMCP.Info & { type: "remote" },
      identity?: { hostRevision?: string; fromHost: boolean },
    ) {
      // Prefer the caller's creation snapshot; only fall back to current HostMcp
      // when create() was invoked without one (e.g. refreshHost discovery).
      const hostRevisionAtCreate = identity?.hostRevision ?? (HostMcp.get()[key] ? HostMcp.revisionOf(key) : undefined)
      const fromHostAtCreate = identity?.fromHost ?? hostRevisionAtCreate != null
      const oauth = allowsOAuth(mcp) ? McpOAuth.current() : undefined
      const generation = oauth?.generation(key, mcp)
      const loginRef: { current: LoginRequired | undefined } = { current: undefined }
      const remoteFetch = oauth?.transport(key, mcp)
      const guardedFetch = remoteFetch
        ? async (input: string | URL, init?: RequestInit) => {
            try {
              return await remoteFetch(input, init)
            } catch (error) {
              if (error instanceof LoginRequired) loginRef.current = error
              throw error
            }
          }
        : undefined
      const transports: Array<{ name: string; transport: TransportWithAuth }> = [
        {
          name: "StreamableHTTP",
          transport: new StreamableHTTPClientTransport(new URL(mcp.url), {
            fetch: guardedFetch,
            requestInit: mcp.headers ? { headers: mcp.headers } : undefined,
          }),
        },
        {
          name: "SSE",
          transport: new SSEClientTransport(new URL(mcp.url), {
            fetch: guardedFetch,
            requestInit: mcp.headers ? { headers: mcp.headers } : undefined,
          }),
        },
      ]

      const connectTimeout = mcp.timeout ?? DEFAULT_TIMEOUT
      let lastStatus: Status | undefined

      for (const { name, transport } of transports) {
        loginRef.current = undefined
        const result = yield* connectTransport(transport, connectTimeout).pipe(
          Effect.map((client) => ({ client, transportName: name })),
          Effect.catch((error) => {
            const lastError = error instanceof Error ? error : new Error(String(error))
            const loginErr = error instanceof LoginRequired ? error : loginRef.current
            if (loginErr) {
              log.info("mcp server requires authentication", { key, transport: name })
              if (loginErr.missing) {
                lastStatus = { status: "needs_client_registration", error: loginErr.message }
                return bus
                  .publish(TuiEvent.ToastShow, {
                    title: "MCP Authentication Required",
                    message: `Server "${key}" requires a pre-registered client ID. Add clientId to your config.`,
                    variant: "warning",
                    duration: 8000,
                  })
                  .pipe(Effect.ignore, Effect.as(undefined))
              }
              if (loginErr.prepared) {
                // Generation-aware publish (R007): current host attempts replace
                // stale pending; stale late Unauthorized cannot register.
                publishPendingOAuthAttempt(key, {
                  prepared: loginErr.prepared,
                  hostRevision: hostRevisionAtCreate,
                  fromHost: fromHostAtCreate,
                })
              }
              lastStatus = { status: "needs_auth", expired: oauth?.expired(key, mcp) }
              return bus
                .publish(TuiEvent.ToastShow, {
                  title: "MCP Authentication Required",
                  message: `Server "${key}" requires authentication. Run: mimo mcp auth ${key}`,
                  variant: "warning",
                  duration: 8000,
                })
                .pipe(Effect.ignore, Effect.as(undefined))
            }

            log.debug("transport connection failed", {
              key,
              transport: name,
              url: ConfigMCP.redactString(mcp.url),
              error: lastError.message,
            })
            lastStatus = { status: "failed" as const, error: lastError.message }
            return Effect.succeed(undefined)
          }),
        )
        if (result) {
          if (generation) grantGenerations.set(result.client, generation)
          clientLoginRefs.set(result.client, loginRef)
          log.info("connected", { key, transport: result.transportName })
          return { client: result.client as MCPClient | undefined, status: { status: "connected" } as Status }
        }
        // If this was an auth error, stop trying other transports
        if (lastStatus?.status === "needs_auth" || lastStatus?.status === "needs_client_registration") break
      }

      return {
        client: undefined as MCPClient | undefined,
        status: (lastStatus ?? { status: "failed", error: "Unknown error" }) as Status,
      }
    })

    const connectLocal = Effect.fn("MCP.connectLocal")(function* (
      key: string,
      mcp: ConfigMCP.Info & { type: "local" },
    ) {
      const [cmd, ...args] = mcp.command
      const cwd = yield* InstanceState.directory
      // Own the child through the public child_process API. SDK StdioClientTransport
      // clears its private `_process` in close() before callers can read exitCode, and
      // onclose does not receive the code — so the failure snapshot must be captured here.
      const transport = new ObservingStdioTransport({
        command: cmd,
        args,
        cwd,
        // childProcessEnv: MCP servers are third-party binaries running as the user.
        // Note for `opencode` configured as its own MCP server: that nested engine no longer
        // inherits the host's credentials or config content, and falls back to reading auth.json
        // and the config file from disk — which is what a plain CLI invocation does anyway.
        env: {
          ...childProcessEnv(),
          ...(cmd === "opencode" ? { BUN_BE_BUN: "1" } : {}),
          ...mcp.environment,
        },
      })
      transport.onerror = (error) => {
        log.info(`mcp transport error: ${error.message}`, { key })
      }
      transport.onStderr = (text) => {
        log.info(`mcp stderr: ${text}`, { key })
      }

      const connectTimeout = mcp.timeout ?? DEFAULT_TIMEOUT
      return yield* connectTransport(transport, connectTimeout).pipe(
        Effect.map((client): { client: MCPClient | undefined; status: Status } => ({
          client,
          status: { status: "connected" },
        })),
        Effect.catch((error): Effect.Effect<{ client: MCPClient | undefined; status: Status }> => {
          const msg = error instanceof Error ? error.message : String(error)
          const exit = transport.exitSnapshot()
          const stderrTail = transport.stderrSnapshot().trim()
          // hostShutdown means close() tore the child down; that signal is our cleanup,
          // not the child's startup-failure cause.
          const natural = exit && !exit.hostShutdown ? exit : undefined
          log.error("local mcp startup failed", {
            key,
            command: ConfigMCP.redactCommand(mcp.command),
            cwd,
            error: msg,
            pid: exit?.pid ?? null,
            exitCode: natural?.exitCode ?? null,
            signalCode: natural?.signalCode ?? null,
            stderr: stderrTail || undefined,
          })
          const detail = [
            msg,
            natural?.exitCode != null ? `exit=${natural.exitCode}` : undefined,
            natural?.signalCode ? `signal=${natural.signalCode}` : undefined,
            stderrTail || undefined,
          ]
            .filter(Boolean)
            .join("; ")
          return Effect.succeed({ client: undefined, status: { status: "failed", error: detail } })
        }),
      )
    })

    const create = Effect.fn("MCP.create")(function* (
      key: string,
      mcp: ConfigMCP.Info,
      identity?: { hostRevision?: string; fromHost: boolean },
    ) {
      if (mcp.enabled === false) {
        log.info("mcp server disabled", { key })
        return DISABLED_RESULT
      }

      log.info("found", { key, type: mcp.type })

      const { client: mcpClient, status } =
        mcp.type === "remote"
          ? yield* connectRemote(key, mcp as ConfigMCP.Info & { type: "remote" }, identity)
          : yield* connectLocal(key, mcp as ConfigMCP.Info & { type: "local" })

      if (!mcpClient) {
        return { status } satisfies CreateResult
      }

      // Ownership stays with this acquire/use/release until create() returns:
      // interruption during tools/list must close the unpublished client.
      const loginRef = clientLoginRefs.get(mcpClient)
      if (loginRef) loginRef.current = undefined
      const listed = yield* Effect.acquireUseRelease(
        Effect.succeed(mcpClient),
        (client) => defs(key, client, mcp.timeout),
        (client, exit) =>
          Exit.isFailure(exit) ? Effect.tryPromise(() => client.close()).pipe(Effect.ignore) : Effect.void,
      )
      if (!listed) {
        yield* Effect.tryPromise(() => mcpClient.close()).pipe(Effect.ignore)
        const loginErr = loginRef?.current
        if (loginErr) {
          if (loginErr.missing) {
            return { status: { status: "needs_client_registration", error: loginErr.message } } satisfies CreateResult
          }
          if (loginErr.prepared) {
            const hostRevisionAtCreate = identity?.hostRevision ?? (HostMcp.get()[key] ? HostMcp.revisionOf(key) : undefined)
            const fromHostAtCreate = identity?.fromHost ?? hostRevisionAtCreate != null
            publishPendingOAuthAttempt(key, {
              prepared: loginErr.prepared,
              hostRevision: hostRevisionAtCreate,
              fromHost: fromHostAtCreate,
            })
          }
          return {
            status: {
              status: "needs_auth",
              expired: mcp.type === "remote" && allowsOAuth(mcp) ? McpOAuth.current().expired(key, mcp) : undefined,
            },
          } satisfies CreateResult
        }
        return { status: { status: "failed", error: "Failed to get tools" } } satisfies CreateResult
      }

      log.info("create() successfully created client", { key, toolCount: listed.length })
      return { mcpClient, status, defs: listed } satisfies CreateResult
    })
    const cfgSvc = yield* Config.Service

    const descendants = Effect.fnUntraced(
      function* (pid: number) {
        if (process.platform === "win32") return [] as number[]
        const pids: number[] = []
        const queue = [pid]
        while (queue.length > 0) {
          const current = queue.shift()!
          const handle = yield* spawner.spawn(ChildProcess.make("pgrep", ["-P", String(current)], { stdin: "ignore" }))
          const text = yield* Stream.mkString(Stream.decodeText(handle.stdout))
          yield* handle.exitCode
          for (const tok of text.split("\n")) {
            const cpid = parseInt(tok, 10)
            if (!isNaN(cpid) && !pids.includes(cpid)) {
              pids.push(cpid)
              queue.push(cpid)
            }
          }
        }
        return pids
      },
      Effect.scoped,
      Effect.catch(() => Effect.succeed([] as number[])),
    )

    function watch(
      s: State,
      name: string,
      client: MCPClient,
      bridge: EffectBridge.Shape,
      timeout?: number,
      sampling?: ConfigMCP.Info["sampling"],
    ) {
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        log.info("tools list changed notification received", { server: name })
        if (s.clients[name] !== client || s.status[name]?.status !== "connected") return
        const resolved = await bridge.promise(getMcpConfig(name))
        if (isClientGrantStale(name, client, resolved?.mcp)) return

        const listed = await bridge.promise(defs(name, client, timeout))
        if (!listed) return
        if (s.clients[name] !== client || s.status[name]?.status !== "connected") return
        const latest = await bridge.promise(getMcpConfig(name))
        if (isClientGrantStale(name, client, latest?.mcp)) return

        s.defs[name] = listed
        await bridge.promise(bus.publish(ToolsChanged, { server: name }).pipe(Effect.ignore))
      })
      // Bind the effective policy for this generation so host deny is not
      // re-resolved from user config alone at sampling time.
      McpSampling.serve(name, client, bridge, undefined, undefined, sampling)
      McpElicitation.serve(name, client, bridge)
    }

    const state = yield* InstanceState.make<State>(
      Effect.fn("MCP.state")(function* () {
        const cfg = yield* cfgSvc.get()
        // Snapshot config and per-name revisions in one sync block so identity
        // always pairs the same generation with the same config object (R009).
        const host = HostMcp.get()
        const hostRevisions = new Map(Object.keys(host).map((name) => [name, HostMcp.revisionOf(name)] as const))
        const config = { ...cfg.mcp, ...host }
        const s: State = {
          added: Object.create(null),
          addedBase: Object.create(null),
          incidents: new Map(),
          host: Object.fromEntries(Object.entries(host).map(([key, value]) => [key, JSON.stringify(value)])),
          hostEntries: { ...host },
          hostRetryAt: {},
          retired: new Set(),
          refresh: Semaphore.makeUnsafe(1),
          status: {},
          clients: {},
          defs: {},
          settled: yield* Deferred.make<void>(),
        }

        // Registered before the connection fiber is forked: finalizers run in
        // reverse order, so in-flight connections are interrupted first and this
        // then closes whatever they managed to store.
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Effect.forEach(
              [...Object.values(s.clients), ...s.retired],
              (client) =>
                Effect.gen(function* () {
                  const pid = client.transport instanceof ObservingStdioTransport ? client.transport.pid : null
                  if (typeof pid === "number") {
                    const pids = yield* descendants(pid)
                    for (const dpid of pids) {
                      try {
                        process.kill(dpid, "SIGTERM")
                      } catch {}
                    }
                  }
                  yield* McpSampling.cancelAll(client)
                  yield* Effect.tryPromise(() => client.close()).pipe(Effect.ignore)
                }),
              { concurrency: "unbounded" },
            )
            for (const [name, attempt] of pendingOAuthAttempts) {
              McpOAuthCallback.cancelPending(name)
              releasePendingAttempt(attempt)
            }
            pendingOAuthAttempts.clear()
          }),
        )

        for (const [key, mcp] of Object.entries(config)) {
          if (isMcpConfigured(mcp) && mcp.enabled !== false) s.status[key] = { status: "pending" }
        }

        // Connect in the background so state initialization (and therefore the
        // first prompt) never waits on the slowest server. `settled` completes
        // once every attempt has finished; `tools()` waits on it with a bound.
        const scope = yield* Effect.scope
        yield* Effect.forEach(
          Object.entries(config),
          ([key, mcp]) =>
            Effect.gen(function* () {
              if (!isMcpConfigured(mcp)) {
                log.error("Ignoring MCP config entry without type", { key })
                return
              }

              if (mcp.enabled === false) {
                s.status[key] = { status: "disabled" }
                return
              }

              const fromHost = key in host
              const hostRevision = hostRevisions.get(key)
              const result = yield* create(key, mcp, { fromHost, hostRevision }).pipe(Effect.catch(() => Effect.void))
              if (!result) return

              if (result.mcpClient) {
                // Status is written only on successful admit/commit (R013).
                // Pre-writing connected would survive a reject-stale discard.
                // Uninterruptible so a connected client is never orphaned
                // between creation and registration.
                yield* Effect.uninterruptible(
                  storeClient(
                    s,
                    key,
                    result.mcpClient,
                    result.defs!,
                    mcp.timeout,
                    hostEffectiveSampling(mcp, fromHost),
                    { fromHost, hostRevision },
                  ),
                )
                return
              }

              s.status[key] = result.status
              if (fromHost && result.status.status === "failed") s.hostRetryAt[key] = Date.now() + 5000
            }).pipe(
              // A rejected or errored attempt writes no status; drop the
              // placeholder so it reads as before (absent) rather than pending forever.
              Effect.ensuring(
                Effect.sync(() => {
                  if (s.status[key]?.status === "pending") delete s.status[key]
                }),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        ).pipe(
          Effect.ensuring(Deferred.succeed(s.settled, undefined)),
          Effect.forkIn(scope, { startImmediately: true }),
        )

        return s
      }),
    )

    // Every accessor except `tools()` observes the fully settled state, so
    // connect/disconnect/add never race the background startup connections.
    const getState = Effect.fnUntraced(function* () {
      const s = yield* InstanceState.get(state)
      yield* Deferred.await(s.settled)
      return s
    })

    function closeClient(s: State, name: string) {
      const client = s.clients[name]
      delete s.defs[name]
      if (!client) return Effect.void
      // Interrupt sampling still running for this client first: once the
      // transport is gone its response can never be delivered, so the fiber
      // would otherwise keep a model call alive with nowhere to send the result.
      return McpSampling.cancelAll(client).pipe(
        Effect.andThen(Effect.tryPromise(() => client.close()).pipe(Effect.ignore)),
      )
    }

    /** Retire a live client gracefully so active turns holding `retain()` finish before `close()`. */
    function retireClient(s: State, client: MCPClient, bridge: EffectBridge.Shape) {
      s.retired.add(client)
      client.retire(() =>
        bridge.promise(
          Effect.gen(function* () {
            // Kill descendants while the parent PID is still valid; transport
            // close only reaps the direct child.
            const pid = client.transport instanceof ObservingStdioTransport ? client.transport.pid : null
            if (typeof pid === "number") {
              const pids = yield* descendants(pid)
              for (const dpid of pids) {
                try {
                  process.kill(dpid, "SIGTERM")
                } catch {}
              }
            }
            yield* McpSampling.cancelAll(client)
            yield* Effect.tryPromise(() => client.close())
          }).pipe(
            Effect.ignore,
            Effect.ensuring(
              Effect.sync(() => {
                s.retired.delete(client)
              }),
            ),
          ),
        ),
      )
    }

    // Refresh only embedder-owned servers. Requests and turn bindings retain
    // their original connection until completion, then retired clients close.
    const refreshHost = Effect.fn("MCP.refreshHost")(function* (s: State) {
      yield* s.refresh.withPermits(1)(
        Effect.gen(function* () {
          const host = HostMcp.get()
          const cfg = yield* cfgSvc.get()
          const bridge = yield* EffectBridge.make()
          // hostRetryAt keeps failed fallbacks reachable after an override is removed.
          for (const name of new Set([...Object.keys(s.host), ...Object.keys(host), ...Object.keys(s.hostRetryAt)])) {
            const revision = JSON.stringify(host[name])
            if (s.host[name] === revision && (!s.hostRetryAt[name] || Date.now() < s.hostRetryAt[name])) continue
            const prevHostEntry = s.hostEntries[name]
            const mcp = host[name] ?? cfg.mcp?.[name]
            if (s.host[name] !== revision) {
              if (prevHostEntry?.type === "remote") {
                yield* Effect.promise(() => McpOAuth.configurationChanged(name, prevHostEntry, mcp)).pipe(Effect.ignore)
              }
              const pending = pendingOAuthAttempts.get(name)
              if (pending?.fromHost && pending.hostRevision !== HostMcp.revisionOf(name)) {
                pendingOAuthAttempts.delete(name)
                McpOAuthCallback.cancelPending(name)
                releasePendingAttempt(pending)
              }
            }
            const result =
              !mcp || !isMcpConfigured(mcp) || mcp.enabled === false
                ? { status: { status: "disabled" as const }, mcpClient: undefined, defs: undefined }
                : yield* create(name, mcp)
            const previous = s.clients[name]
            if (previous) retireClient(s, previous, bridge)
            delete s.clients[name]
            delete s.defs[name]
            s.status[name] = result.status
            if (revision == null) {
              delete s.host[name]
              delete s.hostEntries[name]
            } else {
              s.host[name] = revision
              s.hostEntries[name] = host[name]!
            }
            if (result.status.status === "failed") s.hostRetryAt[name] = Date.now() + 5000
            else delete s.hostRetryAt[name]
            if (result.mcpClient) {
              s.clients[name] = result.mcpClient
              s.defs[name] = result.defs!
              watch(s, name, result.mcpClient, bridge, mcp?.timeout, hostEffectiveSampling(mcp, name in host))
            }
          }
        }),
      )
    })

    function releaseMcpClient(client: MCPClient | undefined) {
      if (!client) return Effect.void
      return McpSampling.cancelAll(client).pipe(
        Effect.andThen(Effect.tryPromise(() => client.close()).pipe(Effect.ignore)),
      )
    }

    const storeClient = Effect.fnUntraced(function* (
      s: State,
      name: string,
      client: MCPClient,
      listed: MCPToolDef[],
      timeout?: number,
      sampling?: ConfigMCP.Info["sampling"],
      opts?: { fromHost?: boolean; hostRevision?: string },
    ) {
      const admit = () => {
        const hostNow = HostMcp.get()[name]
        if (opts?.fromHost) {
          if (!hostNow || hostNow.enabled === false) return "reject-disabled" as const
          if (opts.hostRevision != null && opts.hostRevision !== HostMcp.revisionOf(name)) {
            return "reject-stale" as const
          }
          return "ok" as const
        }
        if (hostNow != null) return "reject-owned" as const
        return "ok" as const
      }
      const discardAttempt = (fallback: Status) => releaseMcpClient(client).pipe(Effect.as(s.status[name] ?? fallback))

      // reject-stale means a newer generation owns the name. Report that live
      // status when present; never fabricate "connected" if none is stored.
      const staleFallback: Status = { status: "disabled" }
      const first = admit()
      if (first !== "ok") {
        return yield* discardAttempt(first === "reject-stale" ? staleFallback : ({ status: "disabled" } as Status))
      }
      const second = admit()
      if (second !== "ok") {
        return yield* discardAttempt(second === "reject-stale" ? staleFallback : ({ status: "disabled" } as Status))
      }
      // Commit first, then release the previous client (R002). Closing previous
      // before commit can leave a dead registry entry if admission is refused.
      const previous = s.clients[name]
      const bridge = yield* EffectBridge.make()
      s.status[name] = { status: "connected" }
      s.clients[name] = client
      s.defs[name] = listed
      delete s.hostRetryAt[name]
      watch(s, name, client, bridge, timeout, sampling)
      if (previous && previous !== client) {
        yield* releaseMcpClient(previous)
      }
      return s.status[name]
    })

    const isClientGrantStale = (name: string, client: MCPClient, entry: ConfigMCP.Info | undefined) => {
      const generation = grantGenerations.get(client)
      if (!generation) return false
      return !entry || !allowsOAuth(entry) || !McpOAuth.current().isGenerationCurrent(name, entry, generation)
    }

    /** Evict dynamically added entries once the underlying config file changes on disk. */
    const syncAddedConfig = Effect.fnUntraced(function* (
      s: State,
      cfgMcp: Record<string, McpEntry> | undefined,
    ) {
      for (const [name, addedEntry] of Object.entries(s.added)) {
        const currentDisk = cfgMcp?.[name] !== undefined ? JSON.stringify(cfgMcp[name]) : undefined
        if (currentDisk !== s.addedBase[name]) {
          delete s.added[name]
          delete s.addedBase[name]
          yield* Effect.promise(() => clearPendingOAuthAttempt(name)).pipe(Effect.ignore)
          yield* Effect.promise(() => McpOAuth.configurationChanged(name, addedEntry, cfgMcp?.[name])).pipe(
            Effect.ignore,
          )
        }
      }
    })

    /** Retire any live client whose OAuth grant has expired, rotated, or been revoked. */
    const pruneStaleClients = Effect.fnUntraced(function* (
      s: State,
      config: Record<string, McpEntry>,
    ) {
      const oauth = McpOAuth.current()
      let bridge: EffectBridge.Shape | undefined
      for (const [name, client] of Object.entries(s.clients)) {
        const raw = config[name]
        const entry = raw && isMcpConfigured(raw) ? raw : undefined
        if (!isClientGrantStale(name, client, entry)) continue
        delete s.clients[name]
        delete s.defs[name]
        if (entry && allowsOAuth(entry) && entry.enabled !== false && s.status[name]?.status !== "disabled") {
          s.status[name] = { status: "needs_auth", expired: oauth.expired(name, entry) }
        }
        bridge ??= yield* EffectBridge.make()
        retireClient(s, client, bridge)
      }
    })

    const effectiveStatus = (s: State, key: string, mcp: ConfigMCP.Info): Status => {
      const current = s.status[key] ?? { status: "disabled" }
      if (allowsOAuth(mcp) && current.status !== "disabled") {
        const oauth = McpOAuth.current()
        if (oauth.expired(key, mcp)) {
          return { status: "needs_auth", expired: true }
        }
        const client = s.clients[key]
        const generation = client && grantGenerations.get(client)
        if (current.status === "connected" && generation) {
          return oauth.isGenerationCurrent(key, mcp, generation) ? { ...current, oauth: true } : { status: "needs_auth" }
        }
      }
      return current
    }

    const status = Effect.fn("MCP.status")(function* () {
      const s = yield* getState()
      yield* refreshHost(s)

      const cfg = yield* cfgSvc.get()
      yield* syncAddedConfig(s, cfg.mcp)
      const owned = HostMcp.get()
      const config = { ...cfg.mcp, ...s.added, ...owned }
      yield* pruneStaleClients(s, config)
      const result: Record<string, Status> = {}

      for (const [key, mcp] of Object.entries(config)) {
        if (!isMcpConfigured(mcp)) continue
        result[key] = effectiveStatus(s, key, mcp)
      }

      return result
    })

    const clients = Effect.fn("MCP.clients")(function* (context?: TurnContext) {
      if (context)
        return Object.fromEntries([...(turnClients.get(context) ?? [])].map(([client, entry]) => [entry.name, client]))
      const s = yield* getState()
      yield* refreshHost(s)
      const cfg = yield* cfgSvc.get()
      yield* syncAddedConfig(s, cfg.mcp)
      const config = { ...cfg.mcp, ...s.added, ...HostMcp.get() }
      yield* pruneStaleClients(s, config)
      return s.clients
    })

    const createAndStore = Effect.fn("MCP.createAndStore")(function* (
      name: string,
      mcp: ConfigMCP.Info,
      sampling?: ConfigMCP.Info["sampling"],
      opts?: { fromHost?: boolean; hostRevision?: string },
    ) {
      // Prefer revision captured at the config-resolution boundary (R006).
      const hostRevision = opts?.hostRevision ?? (HostMcp.get()[name] ? HostMcp.revisionOf(name) : undefined)
      const s = yield* getState()
      const result = yield* create(name, mcp, {
        fromHost: opts?.fromHost === true,
        hostRevision,
      })

      if (!result.mcpClient) {
        // Failure completion uses the same validity rule as success: a host-sourced
        // attempt that is no longer valid must not mutate the current connection.
        const hostNow = HostMcp.get()[name]
        if (opts?.fromHost) {
          const stillValidHost =
            !!hostNow &&
            hostNow.enabled !== false &&
            (hostRevision == null || hostRevision === HostMcp.revisionOf(name))
          if (!stillValidHost) {
            return s.status[name] ?? { status: "disabled" as const }
          }
          s.status[name] = result.status
          return result.status
        }
        if (hostNow == null) {
          s.status[name] = result.status
          // Close only the client we captured; do not delete a replacement by name.
          const victim = s.clients[name]
          yield* releaseMcpClient(victim)
          if (victim && s.clients[name] === victim) {
            delete s.clients[name]
            delete s.defs[name]
          }
        }
        return hostNow == null ? result.status : (s.status[name] ?? { status: "connected" as const })
      }

      // `sampling` must be computed with the same config snapshot as `mcp`.
      return yield* storeClient(s, name, result.mcpClient, result.defs!, mcp.timeout, sampling ?? mcp.sampling, {
        ...opts,
        hostRevision,
      })
    })

    const add = Effect.fn("MCP.add")(function* (name: string, mcp: ConfigMCP.Info) {
      // HostMcp owns readiness and connection shape for host-projected names.
      // User/SDK add must not replace or re-enable a host-owned entry.
      if (HostMcp.get()[name] != null) {
        log.error("MCP name is host-owned; add refused", { name })
        const s = yield* getState()
        // Return the real current status — do not fabricate "disabled".
        return { status: { ...s.status, [name]: s.status[name] ?? { status: "disabled" as const } } }
      }
      const s = yield* getState()
      const cfg = yield* cfgSvc.get()
      yield* syncAddedConfig(s, cfg.mcp)
      const previous = s.added[name] ?? cfg.mcp?.[name]
      if (previous && isMcpConfigured(previous) && previous.type === "remote") {
        yield* Effect.promise(() => McpOAuth.configurationChanged(name, previous, mcp)).pipe(Effect.ignore)
      }
      const sameActiveOAuth =
        previous &&
        isMcpConfigured(previous) &&
        allowsOAuth(previous) &&
        allowsOAuth(mcp) &&
        mcp.enabled !== false &&
        McpOAuth.grantKey(name, previous) === McpOAuth.grantKey(name, mcp)
      if (!sameActiveOAuth) {
        yield* Effect.promise(() => clearPendingOAuthAttempt(name)).pipe(Effect.ignore)
      }
      if (mcp.type === "remote") {
        s.added[name] = mcp
        s.addedBase[name] = cfg.mcp?.[name] !== undefined ? JSON.stringify(cfg.mcp[name]) : undefined
      } else {
        delete s.added[name]
        delete s.addedBase[name]
      }
      yield* createAndStore(name, mcp, undefined, { fromHost: false })
      return { status: mcp.type === "remote" ? { ...s.status, ...(yield* status()) } : s.status }
    })

    const connect = Effect.fn("MCP.connect")(function* (name: string) {
      const resolved = yield* getMcpConfig(name)
      if (!resolved) {
        log.error("MCP config not found or invalid", { name })
        return
      }
      // Explicit connect must not lift a host closed gate.
      if (resolved.hostOwned && resolved.mcp.enabled === false) {
        log.error("MCP is host-owned and disabled; connect refused", { name })
        return
      }
      // Bind config + ownership + revision at the resolution boundary (R006).
      const hostRevision = resolved.hostOwned ? HostMcp.revisionOf(name) : undefined
      yield* createAndStore(
        name,
        { ...resolved.mcp, enabled: true },
        hostEffectiveSampling(resolved.mcp, resolved.hostOwned),
        { fromHost: resolved.hostOwned, hostRevision },
      )
    })

    const disconnect = Effect.fn("MCP.disconnect")(function* (name: string) {
      const s = yield* getState()
      yield* closeClient(s, name)
      delete s.clients[name]
      // Explicit disconnect supersedes any host-refresh cooldown; do not auto-revive.
      delete s.hostRetryAt[name]
      s.status[name] = { status: "disabled" }
    })

    const tools = Effect.fn("MCP.tools")(function* (context?: TurnContext) {
      const result: Record<string, Tool> = {}
      const s = yield* InstanceState.get(state)
      // Bounded wait: a slow or hung server must not hold the turn hostage. Servers
      // still connecting are left out of this call and picked up by a later one
      // (the prompt loop resolves tools every step and announces the delta).
      const settled = yield* Deferred.await(s.settled).pipe(
        Effect.timeoutOption(FIRST_TURN_WAIT),
        Effect.map(Option.isSome),
      )
      if (!settled) {
        log.info("MCP servers still connecting; continuing without them", {
          pending: Object.entries(s.status)
            .filter(([, status]) => status.status === "pending")
            .map(([name]) => name),
        })
      }
      yield* refreshHost(s)

      const cfg = yield* cfgSvc.get()
      yield* syncAddedConfig(s, cfg.mcp)
      const config = { ...cfg.mcp, ...s.added, ...HostMcp.get() }
      yield* pruneStaleClients(s, config)
      const defaultTimeout = cfg.experimental?.mcp_timeout

      const connectedClients = Object.entries(s.clients).filter(
        ([clientName]) => s.status[clientName]?.status === "connected",
      )
      const bridge = yield* EffectBridge.make()

      // Capture bindings synchronously: refresh must not retire a client between
      // selecting it and retaining the tool closures returned to a turn.
      for (const [clientName, client] of connectedClients) {
        const mcpConfig = config[clientName]
        const entry = mcpConfig && isMcpConfigured(mcpConfig) ? mcpConfig : undefined
        if (isClientGrantStale(clientName, client, entry)) continue
        const listed = s.defs[clientName]
        if (!listed) {
          log.warn("missing cached tools for connected server", { clientName })
          continue
        }

        if (context && listed.length) {
          const retained = turnClients.get(context) ?? new Map<MCPClient, { name: string; release: () => void }>()
          if (!retained.has(client)) retained.set(client, { name: clientName, release: client.retain() })
          turnClients.set(context, retained)
        }
        if (entry && allowsOAuth(entry)) {
          const oauth = McpOAuth.current()
          onToolFailure.set(client, (session) => {
            const active = s.clients[clientName]
            // Only skip if replaced by a newer live client; keep recording when
            // pruneStaleClients() already removed the expired client as undefined.
            if ((active && active !== client) || !oauth.expired(clientName, entry)) return
            const list = s.incidents.get(session) ?? []
            if (!list.includes(clientName)) list.push(clientName)
            s.incidents.set(session, list)
            s.status[clientName] = { status: "needs_auth", expired: true }
            void bridge.promise(bus.publish(OAuthExpired, { sessionId: session, server: clientName }).pipe(Effect.ignore))
          })
        }
        const timeout = entry?.timeout ?? defaultTimeout
        for (const mcpTool of listed) {
          result[sanitize(clientName) + "_" + sanitize(mcpTool.name)] = convertMcpTool(
            mcpTool,
            client,
            timeout,
            context,
          )
        }
      }
      return result
    })

    // Bounded wait only on tools(); readiness is the unbound sibling used by
    // entry/server reminders and mcp_tool_search miss diagnostics. Never awaits settled.
    const readiness = Effect.fn("MCP.readiness")(function* () {
      const s = yield* InstanceState.get(state)
      const cfg = yield* cfgSvc.get()
      yield* syncAddedConfig(s, cfg.mcp)
      const owned = HostMcp.get()
      const config = { ...cfg.mcp, ...s.added, ...owned }
      const configuredEntries = Object.entries(config).filter((entry): entry is [string, ConfigMCP.Info] =>
        isMcpConfigured(entry[1]),
      )
      const servers = configuredEntries.map(([name, mcp]) => {
        const current = effectiveStatus(s, name, mcp)
        const listed = s.defs[name] ?? []
        const tools =
          current.status === "connected"
            ? listed.map((mcpTool) => ({
                name: sanitize(name) + "_" + sanitize(mcpTool.name),
                description: mcpTool.description ?? "",
              }))
            : undefined
        return {
          name,
          status: current.status,
          ...(current.status === "failed" || current.status === "needs_client_registration"
            ? { error: current.error }
            : {}),
          ...(current.status === "connected" ? { toolCount: listed.length } : {}),
          ...(tools ? { tools } : {}),
        }
      })
      return { configured: configuredEntries.length > 0, servers }
    })

    function collectFromConnected<T extends { name: string }>(
      s: State,
      config: Record<string, McpEntry>,
      listFn: (c: Client) => Promise<T[]>,
      label: string,
    ) {
      const connected = Object.entries(s.clients).filter(([name, client]) => {
        if (s.status[name]?.status !== "connected") return false
        const mcpConfig = config[name]
        const entry = mcpConfig && isMcpConfigured(mcpConfig) ? mcpConfig : undefined
        return !isClientGrantStale(name, client, entry)
      })
      const releases = connected.map(([, client]) => client.retain())
      return Effect.forEach(
        connected,
        ([clientName, client]) =>
          fetchFromClient(clientName, client, listFn, label).pipe(Effect.map((items) => Object.entries(items ?? {}))),
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map((results) => Object.fromEntries<T & { client: string }>(results.flat())),
        Effect.ensuring(
          Effect.sync(() => {
            for (const release of releases) release()
          }),
        ),
      )
    }

    const prompts = Effect.fn("MCP.prompts")(function* () {
      const s = yield* getState()
      yield* refreshHost(s)
      const cfg = yield* cfgSvc.get()
      yield* syncAddedConfig(s, cfg.mcp)
      const config = { ...cfg.mcp, ...s.added, ...HostMcp.get() }
      yield* pruneStaleClients(s, config)
      return yield* collectFromConnected(s, config, (c) => c.listPrompts().then((r) => r.prompts), "prompts")
    })

    const resources = Effect.fn("MCP.resources")(function* () {
      const s = yield* getState()
      yield* refreshHost(s)
      const cfg = yield* cfgSvc.get()
      yield* syncAddedConfig(s, cfg.mcp)
      const config = { ...cfg.mcp, ...s.added, ...HostMcp.get() }
      yield* pruneStaleClients(s, config)
      return yield* collectFromConnected(s, config, (c) => c.listResources().then((r) => r.resources), "resources")
    })

    const withClient = Effect.fnUntraced(function* <A>(
      clientName: string,
      fn: (client: MCPClient) => Promise<A>,
      label: string,
      meta?: Record<string, unknown>,
    ) {
      const s = yield* getState()
      yield* refreshHost(s)
      const resolved = yield* getMcpConfig(clientName)
      const client = s.clients[clientName]
      if (!client) {
        log.warn(`client not found for ${label}`, { clientName })
        return undefined
      }
      if (isClientGrantStale(clientName, client, resolved?.mcp)) {
        log.warn(`client grant is stale for ${label}`, { clientName })
        delete s.clients[clientName]
        delete s.defs[clientName]
        const bridge = yield* EffectBridge.make()
        retireClient(s, client, bridge)
        return undefined
      }
      const release = client.retain()
      return yield* Effect.tryPromise({
        try: () => fn(client),
        catch: (e: any) => {
          log.error(`failed to ${label}`, { clientName, ...meta, error: e?.message })
          return e
        },
      }).pipe(
        Effect.orElseSucceed(() => undefined),
        Effect.ensuring(Effect.sync(release)),
      )
    })

    const getPrompt = Effect.fn("MCP.getPrompt")(function* (
      clientName: string,
      name: string,
      args?: Record<string, string>,
    ) {
      return yield* withClient(clientName, (client) => client.getPrompt({ name, arguments: args }), "getPrompt", {
        promptName: name,
      })
    })

    const readResource = Effect.fn("MCP.readResource")(function* (clientName: string, resourceUri: string) {
      return yield* withClient(clientName, (client) => client.readResource({ uri: resourceUri }), "readResource", {
        resourceUri,
      })
    })

    const getMcpConfig = Effect.fnUntraced(function* (mcpName: string) {
      const cfg = yield* cfgSvc.get()
      const s = yield* getState()
      yield* syncAddedConfig(s, cfg.mcp)
      const hostEntry = HostMcp.get()[mcpName]
      const mcpConfig = hostEntry ?? s.added[mcpName] ?? cfg.mcp?.[mcpName]
      if (!mcpConfig || !isMcpConfigured(mcpConfig)) return undefined
      // Capture ownership with the config object so async connect cannot re-bind
      // sampling to a later HostMcp revision.
      return { mcp: mcpConfig, hostOwned: hostEntry != null }
    })

    /** Public HTTP/SDK 2-step auth start: probes StreamableHTTP then SSE without replacing any live client. */
    const startAuth = Effect.fn("MCP.startAuth")(function* (mcpName: string, mode: Registration = "auto") {
      const resolved = yield* getMcpConfig(mcpName)
      const mcpConfig = resolved?.mcp
      if (!mcpConfig) throw new Error(`MCP server ${mcpName} not found or disabled`)
      // Auth must not open or complete a disabled server (host-owned or user-configured).
      if (mcpConfig.enabled === false) {
        throw new Error(`MCP server ${mcpName} is disabled`)
      }
      // Capture attempt identity at the start of auth, not after connect completes (R003).
      const hostRevisionAtStart = resolved.hostOwned ? HostMcp.revisionOf(mcpName) : undefined
      if (mcpConfig.type !== "remote") throw new Error(`MCP server ${mcpName} is not a remote server`)
      if (!allowsOAuth(mcpConfig)) throw new Error(`MCP server ${mcpName} does not support OAuth`)

      const oauth = McpOAuth.current()
      let loginRequired: LoginRequired | undefined
      const remoteFetch = oauth.transport(mcpName, mcpConfig, { mode })
      const guardedFetch = async (input: string | URL, init?: RequestInit) => {
        try {
          return await remoteFetch(input, init)
        } catch (error) {
          if (error instanceof LoginRequired) loginRequired = error
          throw error
        }
      }
      const probeTransports: TransportWithAuth[] = [
        new StreamableHTTPClientTransport(new URL(mcpConfig.url), {
          fetch: guardedFetch,
          requestInit: mcpConfig.headers ? { headers: mcpConfig.headers } : undefined,
        }),
        new SSEClientTransport(new URL(mcpConfig.url), {
          fetch: guardedFetch,
          requestInit: mcpConfig.headers ? { headers: mcpConfig.headers } : undefined,
        }),
      ]

      let loginErr: LoginRequired | undefined
      let lastFailure: unknown
      for (const transport of probeTransports) {
        loginRequired = undefined
        const probe = yield* Effect.tryPromise({
          try: async () => {
            const client = createClient()
            try {
              const probeTimeout = mcpConfig.timeout ?? DEFAULT_TIMEOUT
              await withTimeout(client.connect(transport), probeTimeout)
              await withTimeout(client.listTools(), probeTimeout)
            } finally {
              // Public probe never transfers its client to the live connection registry.
              await client.close().catch(() => {})
            }
            return true as const
          },
          catch: (error) => error,
        }).pipe(Effect.result)

        if (probe._tag === "Success") {
          return { authorizationUrl: "", oauthState: randomBytes(32).toString("hex") }
        }
        loginErr = probe.failure instanceof LoginRequired ? probe.failure : loginRequired
        if (loginErr) break
        lastFailure = probe.failure
      }

      if (!loginErr) {
        return yield* Effect.die(lastFailure)
      }

      const prepareController = new AbortController()
      const preparePromise = oauth.prepareAuth(mcpName, mcpConfig, {
        mode,
        bindCallback: true,
        signal: prepareController.signal,
      })
      const prepared = yield* Effect.tryPromise({
        try: () => preparePromise,
        catch: (error) => error,
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            prepareController.abort()
            const settled = await preparePromise.catch(() => undefined)
            await settled?.releaseCallback?.().catch(() => {})
          }),
        ),
        Effect.catch((error) => Effect.die(error)),
      )

      const attempt: PendingOAuthAttempt = {
        prepared,
        hostRevision: hostRevisionAtStart,
        fromHost: resolved.hostOwned,
        interactive: true,
      }
      // Same identity-bound publish as connectRemote (R007).
      if (!publishPendingOAuthAttempt(mcpName, attempt)) {
        return yield* Effect.die(new Error("OAuth attempt superseded"))
      }

      // Accept browser loopback redirects directly as well as manual /auth/callback calls.
      const bridge = yield* EffectBridge.make()
      void McpOAuthCallback.waitForCallback(prepared.oauthState, mcpName)
        .then((code) => {
          if (pendingOAuthAttempts.get(mcpName) === attempt) {
            return bridge.promise(finishAuth(mcpName, code).pipe(Effect.ignore))
          }
        })
        .catch(() => {
          // Cancelled by manual finishAuth (attempt.finishing === true), removeAuth, replacement, or timeout.
          if (pendingOAuthAttempts.get(mcpName) === attempt && !attempt.finishing) {
            pendingOAuthAttempts.delete(mcpName)
            releasePendingAttempt(attempt)
          }
        })

      return {
        authorizationUrl: prepared.authorizationUrl.href,
        oauthState: prepared.oauthState,
      }
    })

    const serverTools = Effect.fn("MCP.serverTools")(function* (name: string) {
      const s = yield* getState()
      const resolved = yield* getMcpConfig(name)
      const client = s.clients[name]
      if (!resolved || !client || s.status[name]?.status !== "connected") return undefined
      if (isClientGrantStale(name, client, resolved.mcp)) return undefined
      return s.defs[name]?.map(({ name, description }) => ({ name, description }))
    })

    const oauthTools = Effect.fn("MCP.oauthTools")(function* (name: string) {
      const s = yield* getState()
      const resolved = yield* getMcpConfig(name)
      const client = s.clients[name]
      const oauth = McpOAuth.current()
      if (
        !resolved ||
        !client ||
        !allowsOAuth(resolved.mcp) ||
        !oauth.authorized(name, resolved.mcp) ||
        !oauth.isGenerationCurrent(name, resolved.mcp, grantGenerations.get(client)) ||
        s.status[name]?.status !== "connected"
      )
        return undefined
      return s.defs[name]?.map(({ name, description }) => ({ name, description }))
    })

    /** Remove a server from all session OAuth expiry incident lists. */
    function clearServerIncidents(s: State, mcpName: string) {
      for (const [session, list] of s.incidents) {
        const remaining = list.filter((item) => item !== mcpName)
        if (remaining.length) s.incidents.set(session, remaining)
        else s.incidents.delete(session)
      }
    }

    const oauthIncidents = Effect.fn("MCP.oauthIncidents")(function* (session: string, dismiss?: string | true) {
      const s = yield* InstanceState.get(state)
      const list = s.incidents.get(session)
      if (!list?.length) return [] as string[]
      if (dismiss === true) {
        s.incidents.delete(session)
        return [] as string[]
      }
      const cfg = yield* cfgSvc.get()
      yield* syncAddedConfig(s, cfg.mcp)
      const host = HostMcp.get()
      const oauth = McpOAuth.current()
      const retained = list.filter((name) => {
        if (name === dismiss) return false
        const entry = host[name] ?? s.added[name] ?? cfg.mcp?.[name]
        return (
          s.status[name]?.status === "needs_auth" &&
          !!entry &&
          isMcpConfigured(entry) &&
          allowsOAuth(entry) &&
          oauth.expired(name, entry)
        )
      })
      if (retained.length) s.incidents.set(session, retained)
      else s.incidents.delete(session)
      return retained
    })

    const oauthIncident = Effect.fn("MCP.oauthIncident")(function* (session: string, dismiss?: string | true) {
      const list = yield* oauthIncidents(session, dismiss)
      return list[0]
    })

    const authenticate = Effect.fn("MCP.authenticate")(function* (
      mcpName: string,
      mode: Registration = "auto",
      opts?: Pick<LoginOptions, "noBrowser">,
    ) {
      const resolved = yield* getMcpConfig(mcpName)
      if (resolved?.hostOwned && resolved.mcp.enabled === false) {
        throw new Error(`MCP server ${mcpName} is host-owned and disabled`)
      }
      if (!resolved || !allowsOAuth(resolved.mcp) || resolved.mcp.enabled === false) {
        return { status: "failed", error: "OAuth is unavailable" } as Status
      }
      // Release any abandoned 2-step startAuth() attempt and its callback lease before starting a fresh login.
      yield* Effect.promise(() => clearPendingOAuthAttempt(mcpName)).pipe(Effect.ignore)
      const config = resolved.mcp
      const hostRevisionAtStart = resolved.hostOwned ? HostMcp.revisionOf(mcpName) : undefined
      const oauth = McpOAuth.current()
      const currentStatus = (yield* getState()).status[mcpName]?.status
      // If not already known to need auth and no grant is stored, probe first so open
      // servers (and host-generation boundaries) settle without entering OAuth discovery.
      if (!oauth.authorized(mcpName, config) && currentStatus !== "needs_auth" && currentStatus !== "needs_client_registration") {
        const probed = yield* createAndStore(mcpName, config, hostEffectiveSampling(config, resolved.hostOwned), {
          fromHost: resolved.hostOwned,
          hostRevision: hostRevisionAtStart,
        })
        if (probed.status === "connected" || probed.status === "disabled") {
          return probed
        }
      }
      const bridge = yield* EffectBridge.make()
      const controller = new AbortController()
      const loginPromise = oauth.login(mcpName, config, mode, {
        signal: controller.signal,
        noBrowser: opts?.noBrowser,
        onBrowserOpenFailed: (url) => {
          log.warn("failed to open browser, user must open URL manually", { mcpName })
          void bridge.promise(bus.publish(BrowserOpenFailed, { mcpName, url }).pipe(Effect.ignore))
        },
      })
      const login = yield* Effect.tryPromise({
        try: () => loginPromise,
        catch: (e) => e,
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            controller.abort()
            await loginPromise.catch(() => {})
          }),
        ),
        Effect.result,
      )
      if (login._tag === "Failure") {
        if (login.failure instanceof LoginRequired && login.failure.missing) {
          const next: Status = { status: "needs_client_registration", error: login.failure.message }
          const stillCurrentOwner = resolved.hostOwned
            ? hostRevisionAtStart === HostMcp.revisionOf(mcpName)
            : HostMcp.revisionOf(mcpName) == null
          if (stillCurrentOwner) {
            const current = yield* getMcpConfig(mcpName)
            if (
              current &&
              current.hostOwned === resolved.hostOwned &&
              current.mcp.enabled !== false &&
              allowsOAuth(current.mcp) &&
              McpOAuth.grantKey(mcpName, current.mcp) === McpOAuth.grantKey(mcpName, config)
            ) {
              const s = yield* getState()
              s.status[mcpName] = next
            }
          }
          return next
        }
        log.warn("oauth login failed", {
          mcpName,
          reason: ConfigMCP.redactString(
            login.failure instanceof Error ? login.failure.message : String(login.failure),
          ),
        })
        return { status: "failed", error: "OAuth login did not complete" } as Status
      }
      const current = yield* getMcpConfig(mcpName)
      if (
        !current ||
        current.hostOwned !== resolved.hostOwned ||
        (resolved.hostOwned && hostRevisionAtStart !== HostMcp.revisionOf(mcpName)) ||
        current.mcp.enabled === false ||
        !allowsOAuth(current.mcp) ||
        McpOAuth.grantKey(mcpName, current.mcp) !== McpOAuth.grantKey(mcpName, config)
      ) {
        yield* Effect.promise(() => oauth.forget(mcpName, config)).pipe(Effect.ignore)
        return { status: "failed", error: "OAuth configuration changed" } as Status
      }
      const nextStatus = yield* createAndStore(mcpName, config, hostEffectiveSampling(config, resolved.hostOwned), {
        fromHost: resolved.hostOwned,
        hostRevision: hostRevisionAtStart,
      })
      if (nextStatus.status === "connected") {
        const s = yield* getState()
        clearServerIncidents(s, mcpName)
        return effectiveStatus(s, mcpName, config)
      }
      return nextStatus
    })

    const finishAuth = Effect.fn("MCP.finishAuth")(function* (mcpName: string, authorizationCode: string) {
      const attempt = pendingOAuthAttempts.get(mcpName)
      if (!attempt) throw new Error(`No pending OAuth flow for MCP server: ${mcpName}`)
      if (attempt.finishing) {
        return { status: "failed", error: "OAuth completion already in progress" } as Status
      }
      attempt.finishing = true
      McpOAuthCallback.cancelPending(mcpName)

      const { prepared, hostRevision, fromHost } = attempt
      const oauth = McpOAuth.current()

      const releaseIfCurrent = Effect.promise(async () => {
        if (pendingOAuthAttempts.get(mcpName) === attempt) {
          pendingOAuthAttempts.delete(mcpName)
          McpOAuthCallback.cancelPending(mcpName)
        }
        await prepared.releaseCallback?.().catch(() => {})
      })

      const isCurrentAttempt = () =>
        pendingOAuthAttempts.get(mcpName) === attempt &&
        (fromHost ? hostRevision === HostMcp.revisionOf(mcpName) : HostMcp.revisionOf(mcpName) == null)

      const exchangeController = new AbortController()
      const exchanged = yield* Effect.gen(function* () {
        const before = yield* getMcpConfig(mcpName)
        if (
          !isCurrentAttempt() ||
          !before ||
          before.hostOwned !== fromHost ||
          before.mcp.enabled === false ||
          !allowsOAuth(before.mcp) ||
          McpOAuth.grantKey(mcpName, before.mcp) !== McpOAuth.grantKey(mcpName, prepared.config)
        ) {
          return { ok: false as const, status: { status: "failed", error: "OAuth configuration changed" } as Status }
        }

        const exchangePromise = oauth.exchangePrepared(prepared, authorizationCode, {
          signal: exchangeController.signal,
          shouldCommit: isCurrentAttempt,
        })
        const exchange = yield* Effect.tryPromise({
          try: () => exchangePromise,
          catch: (error) => error,
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.promise(async () => {
              exchangeController.abort()
              await exchangePromise.catch(() => {})
            }),
          ),
          Effect.result,
        )

        if (exchange._tag === "Failure") {
          const message = exchange.failure instanceof Error ? exchange.failure.message : String(exchange.failure)
          if (message === "OAuth attempt superseded") {
            log.info("stale oauth completion ignored", { mcpName })
            return { ok: false as const, status: { status: "failed", error: "OAuth attempt superseded" } as Status }
          }
          log.error("failed to finish oauth", { mcpName, error: message })
          return { ok: false as const, status: { status: "failed", error: "OAuth completion failed" } as Status }
        }
        return { ok: true as const }
      }).pipe(Effect.ensuring(releaseIfCurrent))

      if (!exchanged.ok) return exchanged.status

      const resolved = yield* getMcpConfig(mcpName)
      if (
        !resolved ||
        resolved.hostOwned !== fromHost ||
        (fromHost && hostRevision !== HostMcp.revisionOf(mcpName)) ||
        resolved.mcp.enabled === false ||
        !allowsOAuth(resolved.mcp) ||
        McpOAuth.grantKey(mcpName, resolved.mcp) !== McpOAuth.grantKey(mcpName, prepared.config)
      ) {
        yield* Effect.promise(() => oauth.forget(mcpName, prepared.config)).pipe(Effect.ignore)
        return { status: "failed", error: "OAuth configuration changed" } as Status
      }

      const nextStatus = yield* createAndStore(mcpName, resolved.mcp, hostEffectiveSampling(resolved.mcp, fromHost), {
        fromHost,
        hostRevision,
      })
      if (nextStatus.status === "connected") {
        const s = yield* getState()
        clearServerIncidents(s, mcpName)
        return effectiveStatus(s, mcpName, resolved.mcp)
      }
      return nextStatus
    })

    const removeAuth = Effect.fn("MCP.removeAuth")(function* (mcpName: string) {
      const oauth = McpOAuth.current()
      const resolved = yield* getMcpConfig(mcpName)
      yield* Effect.promise(() => clearPendingOAuthAttempt(mcpName)).pipe(Effect.ignore)
      if (resolved && allowsOAuth(resolved.mcp)) {
        const config = resolved.mcp
        yield* Effect.promise(() => oauth.forget(mcpName, config))
        yield* Effect.promise(() => oauth.forgetByName(mcpName))
        yield* disconnect(mcpName)
        const s = yield* getState()
        clearServerIncidents(s, mcpName)
        s.status[mcpName] = config.enabled === false ? { status: "disabled" } : { status: "needs_auth" }
      } else {
        yield* Effect.promise(() => oauth.forgetByName(mcpName))
      }
      log.info("removed oauth credentials", { mcpName })
    })

    const supportsOAuth = Effect.fn("MCP.supportsOAuth")(function* (mcpName: string) {
      const resolved = yield* getMcpConfig(mcpName)
      if (!resolved || resolved.mcp.enabled === false) return false
      return allowsOAuth(resolved.mcp)
    })

    const hasStoredTokens = Effect.fn("MCP.hasStoredTokens")(function* (mcpName: string) {
      const resolved = yield* getMcpConfig(mcpName)
      if (!resolved || !allowsOAuth(resolved.mcp)) return false
      return McpOAuth.current().authorized(mcpName, resolved.mcp)
    })

    const getAuthStatus = Effect.fn("MCP.getAuthStatus")(function* (mcpName: string) {
      const resolved = yield* getMcpConfig(mcpName)
      if (!resolved || !allowsOAuth(resolved.mcp)) return "not_authenticated" as AuthStatus
      return McpOAuth.current().authStatus(mcpName, resolved.mcp) as AuthStatus
    })

    return Service.of({
      status,
      clients,
      tools,
      readiness,
      prompts,
      resources,
      add,
      connect,
      disconnect,
      getPrompt,
      readResource,
      startAuth,
      authenticate,
      serverTools,
      oauthTools,
      oauthIncident,
      oauthIncidents,
      finishAuth,
      removeAuth,
      supportsOAuth,
      hasStoredTokens,
      getAuthStatus,
    })
  }),
)

export type AuthStatus = "authenticated" | "expired" | "not_authenticated"

// --- Per-service runtime ---

export const defaultLayer = layer.pipe(
  Layer.provide(Bus.layer),
  Layer.provide(Config.defaultLayer),
  Layer.provide(CrossSpawnSpawner.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
)

export * as MCP from "."
