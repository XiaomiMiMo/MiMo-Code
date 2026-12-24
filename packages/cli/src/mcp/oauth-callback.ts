import { createConnection } from "net"
import { createServer, type IncomingMessage, type ServerResponse } from "http"
import type { AddressInfo } from "net"
import { Log } from "../util"

const log = Log.create({ service: "mcp.oauth-callback" })

export const OAUTH_CALLBACK_PORT = 19876
export const OAUTH_CALLBACK_PATH = "/mcp/oauth/callback"

/**
 * Parse a redirect URI to extract host, port and path for the callback server.
 * Returns defaults if the URI can't be parsed.
 */
export function parseRedirectUri(redirectUri?: string): { host: string; port: number; path: string } {
  if (!redirectUri) {
    return { host: "127.0.0.1", port: OAUTH_CALLBACK_PORT, path: OAUTH_CALLBACK_PATH }
  }

  try {
    const url = new URL(redirectUri)
    const host = url.hostname.toLowerCase() === "localhost" ? "localhost" : "127.0.0.1"
    const port = url.port ? parseInt(url.port, 10) : url.protocol === "https:" ? 443 : 80
    const path = url.pathname || OAUTH_CALLBACK_PATH
    return { host, port, path }
  } catch {
    return { host: "127.0.0.1", port: OAUTH_CALLBACK_PORT, path: OAUTH_CALLBACK_PATH }
  }
}

// Current callback server configuration (may differ from defaults if custom redirectUri or fallback port is used)
let currentHost = "127.0.0.1"
let currentPort = OAUTH_CALLBACK_PORT
let currentPath = OAUTH_CALLBACK_PATH

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

const HTML_SUCCESS = `<!DOCTYPE html>
<html>
<head>
  <title>MiMoCode - Authorization Successful</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; background: #1a1a2e; color: #eee; }
    .container { text-align: center; padding: 2rem; }
    h1 { color: #4ade80; margin-bottom: 1rem; }
    p { color: #aaa; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Authorization Successful</h1>
    <p>You can close this window and return to MiMoCode.</p>
  </div>
  <script>setTimeout(() => window.close(), 2000);</script>
</body>
</html>`

const HTML_ERROR = (error: string) => `<!DOCTYPE html>
<html>
<head>
  <title>MiMoCode - Authorization Failed</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; background: #1a1a2e; color: #eee; }
    .container { text-align: center; padding: 2rem; }
    h1 { color: #f87171; margin-bottom: 1rem; }
    p { color: #aaa; }
    .error { color: #fca5a5; font-family: monospace; margin-top: 1rem; padding: 1rem; background: rgba(248,113,113,0.1); border-radius: 0.5rem; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Authorization Failed</h1>
    <p>An error occurred during authorization.</p>
    <div class="error">${escapeHtml(error)}</div>
  </div>
</body>
</html>`

interface PendingAuth {
  resolve: (code: string) => void
  reject: (error: Error) => void
  timeout: ReturnType<typeof setTimeout>
}

let server: ReturnType<typeof createServer> | undefined
let ipv6Server: ReturnType<typeof createServer> | undefined
let lifecycle: Promise<void> = Promise.resolve()
const activeLeases = new Set<symbol>()
const pendingAuths = new Map<string, PendingAuth>()
// Reverse index: mcpName → oauthState, so cancelPending(mcpName) can
// find the right entry in pendingAuths (which is keyed by oauthState).
const mcpNameToState = new Map<string, string>()

const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000 // 5 minutes

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = lifecycle.then(fn, fn)
  lifecycle = next.then(
    () => {},
    () => {},
  )
  return next
}

function cleanupStateIndex(oauthState: string) {
  for (const [name, state] of mcpNameToState) {
    if (state === oauthState) {
      mcpNameToState.delete(name)
      break
    }
  }
}

function handleRequest(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url || "/", `http://localhost:${currentPort}`)

  res.setHeader("Cache-Control", "no-store")
  res.setHeader("Referrer-Policy", "no-referrer")
  res.setHeader("Connection", "close")
  const hostHeader = (req.headers.host ?? "").toLowerCase()
  const allowedHosts = [`127.0.0.1:${currentPort}`, `localhost:${currentPort}`, `[::1]:${currentPort}`]
  if (req.method !== "GET" || !allowedHosts.includes(hostHeader)) {
    res.writeHead(400).end("Invalid OAuth callback")
    return
  }
  if (url.pathname !== currentPath) {
    res.writeHead(404)
    res.end("Not found")
    return
  }

  // A cross-origin redirect after the consent POST can serialize its origin as "null".
  // Accept it only for navigation when the browser supplies Fetch Metadata.
  const origin = req.headers.origin
  const mode = req.headers["sec-fetch-mode"]
  if (
    (origin != null && origin !== "null") ||
    (mode != null && mode !== "navigate") ||
    url.searchParams.getAll("state").length > 1 ||
    url.searchParams.getAll("code").length > 1 ||
    url.searchParams.getAll("error").length > 1 ||
    (url.searchParams.has("code") && url.searchParams.has("error"))
  ) {
    res.writeHead(400).end("Invalid OAuth callback")
    return
  }

  const code = url.searchParams.get("code")
  const state = url.searchParams.get("state")
  const error = url.searchParams.get("error")

  log.info("received oauth callback", {
    hasCode: !!code,
    hasError: !!error,
    ...(error ? { oauthError: error.slice(0, 64) } : {}),
  })

  // Enforce state parameter presence
  if (!state) {
    const errorMsg = "Missing required state parameter - potential CSRF attack"
    log.error("oauth callback missing state parameter")
    res.writeHead(400, { "Content-Type": "text/html" })
    res.end(HTML_ERROR(errorMsg))
    return
  }

  if (!code && !error) {
    res.writeHead(400, { "Content-Type": "text/html" })
    res.end(HTML_ERROR("No authorization code provided"))
    return
  }

  // An OAuth denial must match a pending login just like a successful response.
  const pending = pendingAuths.get(state)
  if (!pending) {
    const errorMsg = "Invalid or expired state parameter - potential CSRF attack"
    log.error("oauth callback with invalid state")
    res.writeHead(400, { "Content-Type": "text/html" })
    res.end(HTML_ERROR(errorMsg))
    return
  }

  clearTimeout(pending.timeout)
  pendingAuths.delete(state)
  cleanupStateIndex(state)

  // Flush the HTML page before settling the pending promise, while also settling
  // on premature socket close so a disconnected client never hangs until timeout.
  let settled = false
  const settle = (fn: () => void) => () => {
    if (settled) return
    settled = true
    fn()
  }

  if (!code) {
    const errorMsg = "Authorization denied"
    const rejectOnce = settle(() => pending.reject(new Error(errorMsg)))
    res.once("close", rejectOnce)
    res.writeHead(200, { "Content-Type": "text/html" })
    res.end(HTML_ERROR(errorMsg), rejectOnce)
    return
  }

  const resolveOnce = settle(() => pending.resolve(code))
  res.once("close", resolveOnce)
  res.writeHead(200, { "Content-Type": "text/html" })
  res.end(HTML_SUCCESS, resolveOnce)
}

async function closeServer(instance: ReturnType<typeof createServer> | undefined): Promise<void> {
  if (!instance) return
  await new Promise<void>((resolve) => {
    instance.close(() => resolve())
    instance.closeAllConnections?.()
  })
}

async function stopLocked(): Promise<void> {
  const current = server
  const currentV6 = ipv6Server
  server = undefined
  ipv6Server = undefined
  activeLeases.clear()
  if (current || currentV6) {
    await Promise.all([closeServer(current), closeServer(currentV6)])
    log.info("oauth callback server stopped")
  }

  for (const [_name, pending] of pendingAuths) {
    clearTimeout(pending.timeout)
    pending.reject(new Error("OAuth callback server stopped"))
  }
  pendingAuths.clear()
  mcpNameToState.clear()
}

function bindLoopback(
  port: number,
  address: "127.0.0.1" | "::1" = "127.0.0.1",
): Promise<{ created: ReturnType<typeof createServer>; port: number }> {
  return new Promise((resolve, reject) => {
    const created = createServer(handleRequest)
    created.once("error", reject)
    created.listen(port, address, () => {
      const addr = created.address() as AddressInfo | null
      if (!addr?.port) {
        created.close()
        reject(new Error("OAuth callback server failed to bind port"))
        return
      }
      resolve({ created, port: addr.port })
    })
  })
}

async function ensureIpv6Companion(port: number): Promise<void> {
  if (ipv6Server) return
  try {
    ipv6Server = (await bindLoopback(port, "::1")).created
  } catch {
    // IPv4-only environments or already-dual-stack sockets continue on 127.0.0.1.
  }
}

export interface EnsureRunningOptions {
  /** When true, fall back to an ephemeral 127.0.0.1 port if the default port is busy. */
  allowFallback?: boolean
}

export interface CallbackLease {
  url: string
  release: () => Promise<void>
}

async function ensureRunningLocked(redirectUri?: string, opts?: EnsureRunningOptions): Promise<string> {
  const { host, port, path } = parseRedirectUri(redirectUri)
  const allowFallback = opts?.allowFallback === true && !redirectUri

  if (server) {
    if (allowFallback && currentPath === path) {
      if (host === "localhost") await ensureIpv6Companion(currentPort)
      return `http://${host}:${currentPort}${currentPath}`
    }
    if (!allowFallback && currentPort === port && currentPath === path) {
      currentHost = host
      if (host === "localhost") await ensureIpv6Companion(currentPort)
      return `http://${host}:${currentPort}${currentPath}`
    }
    if (pendingAuths.size > 0 || activeLeases.size > 0) {
      throw new Error("OAuth callback server is busy on another endpoint")
    }
    log.info("stopping oauth callback server to reconfigure", { oldPort: currentPort, newPort: port })
    await stopLocked()
  }

  let bound: { created: ReturnType<typeof createServer>; port: number }
  try {
    bound = await bindLoopback(port, "127.0.0.1")
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === "EADDRINUSE") {
      if (!allowFallback) {
        throw new Error("OAuth callback port is in use")
      }
      log.info("default oauth callback port in use, falling back to ephemeral port", { port })
      bound = await bindLoopback(0, "127.0.0.1")
    } else {
      throw err
    }
  }

  server = bound.created
  currentHost = host
  currentPort = bound.port
  currentPath = path
  if (host === "localhost") {
    await ensureIpv6Companion(bound.port)
  }
  log.info("oauth callback server started", { port: currentPort, path: currentPath, ipv6: Boolean(ipv6Server) })
  return `http://${currentHost}:${currentPort}${currentPath}`
}

/**
 * Start (or reuse) the loopback OAuth callback server and return the exact bound callback URL.
 */
export function ensureRunning(redirectUri?: string, opts?: EnsureRunningOptions): Promise<string> {
  return enqueue(() => ensureRunningLocked(redirectUri, opts))
}

/**
 * Start (or reuse) the loopback OAuth callback server and hold a ref-counted lease until
 * `release()` is invoked. While any lease is held, `stopIfIdle()` will not stop the listener.
 */
export function acquire(redirectUri?: string, opts?: EnsureRunningOptions): Promise<CallbackLease> {
  return enqueue(async () => {
    const url = await ensureRunningLocked(redirectUri, opts)
    const lease = Symbol("oauth-callback-lease")
    activeLeases.add(lease)
    let released = false
    const release = () => {
      if (released) return Promise.resolve()
      released = true
      return enqueue(async () => {
        activeLeases.delete(lease)
        if (pendingAuths.size === 0 && activeLeases.size === 0) {
          await stopLocked()
        }
      })
    }
    return { url, release }
  })
}

export function waitForCallback(oauthState: string, mcpName?: string): Promise<string> {
  if (mcpName) {
    const existing = mcpNameToState.get(mcpName)
    if (existing && existing !== oauthState) {
      cancelPending(mcpName)
    }
    mcpNameToState.set(mcpName, oauthState)
  }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (pendingAuths.has(oauthState)) {
        pendingAuths.delete(oauthState)
        if (mcpName && mcpNameToState.get(mcpName) === oauthState) mcpNameToState.delete(mcpName)
        reject(new Error("OAuth callback timeout - authorization took too long"))
      }
    }, CALLBACK_TIMEOUT_MS)

    pendingAuths.set(oauthState, { resolve, reject, timeout })
  })
}

export function cancelPending(mcpName: string): void {
  // Look up the oauthState for this mcpName via the reverse index
  const oauthState = mcpNameToState.get(mcpName)
  const key = oauthState ?? mcpName
  const pending = pendingAuths.get(key)
  if (pending) {
    clearTimeout(pending.timeout)
    pendingAuths.delete(key)
    mcpNameToState.delete(mcpName)
    pending.reject(new Error("Authorization cancelled"))
  }
}

export function hasPending(): boolean {
  return pendingAuths.size > 0 || activeLeases.size > 0
}

export async function isPortInUse(port: number = OAUTH_CALLBACK_PORT): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(port, "127.0.0.1")
    socket.on("connect", () => {
      socket.destroy()
      resolve(true)
    })
    socket.on("error", () => {
      resolve(false)
    })
  })
}

export function stop(): Promise<void> {
  return enqueue(stopLocked)
}

/** Stop the callback listener only when no pending OAuth states or active leases remain. */
export function stopIfIdle(): Promise<void> {
  return enqueue(async () => {
    if (pendingAuths.size > 0 || activeLeases.size > 0) return
    await stopLocked()
  })
}

export function isRunning(): boolean {
  return server !== undefined
}

export function currentUrl(): string | undefined {
  return server ? `http://${currentHost}:${currentPort}${currentPath}` : undefined
}

export * as McpOAuthCallback from "./oauth-callback"
