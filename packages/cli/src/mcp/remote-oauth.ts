import { createHash, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import open from "open"
import * as sdk from "@modelcontextprotocol/sdk/client/auth.js"
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js"
import type { ConfigMCP } from "../config/mcp"
import { Global } from "../global"
import { Log } from "../util"
import { McpOAuthCallback, OAUTH_CALLBACK_PORT, OAUTH_CALLBACK_PATH } from "./oauth-callback"

const log = Log.create({ service: "mcp.remote-oauth" })
const DEFAULT_CLIENT_NAME = "MiMoCode"
const TERMINAL_REFRESH_ERRORS = new Set([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "invalid_token",
  "access_denied",
])
const RETRYABLE_POST_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "tools/list",
  "resources/list",
  "prompts/list",
])

export interface OAuthHost {
  clientName?: string
  clientMetadataUrl?: string
  open?: (url: string) => Promise<unknown>
  read?: () => string | undefined
  write?: (value: string | undefined) => Promise<void>
  onBrowserOpenFailed?: (mcpName: string, url: string) => void
}

export interface LoginOptions {
  signal?: AbortSignal
  noBrowser?: boolean
  onBrowserOpenFailed?: (url: string) => void
}

export interface PreparedAuth {
  name: string
  config: ConfigMCP.Remote
  issuer: URL
  metadata: NonNullable<Awaited<ReturnType<typeof sdk.discoverOAuthServerInfo>>["authorizationServerMetadata"]>
  client: OAuthClientInformationMixed
  codeVerifier: string
  redirectUrl: URL
  authorizationUrl: URL
  oauthState: string
  resource?: URL
  metadataUrl?: string
  releaseCallback?: () => Promise<void>
}

export interface StoredGrantSummary {
  id: string
  name?: string
  url?: string
  clientId: string
  hasTokens: boolean
  hasRefreshToken: boolean
  expiresAt?: number
  issuer: string
}

export function enabled(config: ConfigMCP.Info): config is Remote {
  if (config.type !== "remote" || config.oauth === false) return false
  if (!config.headers) return true
  return !Object.keys(config.headers).some((k) => k.toLowerCase() === "authorization")
}

export type Registration = "auto" | "cimd" | "dcr"
type Remote = ConfigMCP.Remote
type Choice = { clientId?: string; cimd?: string; supportsCimd: boolean; dcr: boolean }
type Grant = {
  name?: string
  url?: string
  generation: string
  client: OAuthClientInformationMixed
  tokens: OAuthTokens
  expires?: number
  issuer: string
  endpoint: string
  resource?: string
  metadataUrl?: string
  /** In-memory marker for entries read from legacy `mcp-auth.json` format; never persisted. */
  legacy?: true
}

type LegacyEntry = {
  tokens?: {
    accessToken: string
    refreshToken?: string
    expiresAt?: number
    scope?: string
  }
  clientInfo?: {
    clientId: string
    clientSecret?: string
    clientIdIssuedAt?: number
    clientSecretExpiresAt?: number
  }
  codeVerifier?: string
  oauthState?: string
  serverUrl?: string
}
type Attempt = { signal: AbortController; url?: string }
const callback = "http://127.0.0.1:" + OAUTH_CALLBACK_PORT + OAUTH_CALLBACK_PATH

export class LoginRequired extends Error {
  constructor(
    readonly missing = false,
    readonly prepared?: PreparedAuth,
  ) {
    super(missing ? "OAuth client registration required" : "OAuth authentication required")
  }
}

export const dynamicRegistration = Symbol("DCR")
export function registration(mode: Registration, options: Choice) {
  if (mode === "auto" && options.clientId) return options.clientId
  if (mode !== "dcr" && options.supportsCimd && options.cimd) return options.cimd
  if (mode !== "cimd" && options.dcr) return dynamicRegistration
}

function safe(url: URL, loopback = false) {
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(loopback && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  ) {
    throw new Error("Unsafe OAuth endpoint")
  }
  return url
}

function normalizeUrl(input: string | URL): string {
  const url = typeof input === "string" ? new URL(input) : new URL(input.href)
  const pathname = url.pathname.replace(/\/+$/, "") || "/"
  url.pathname = pathname
  return url.href
}

function validateRedirectUrl(raw: string): URL {
  const redirectUrl = new URL(raw)
  if (
    redirectUrl.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(redirectUrl.hostname) ||
    !redirectUrl.port ||
    redirectUrl.username ||
    redirectUrl.password ||
    redirectUrl.search ||
    redirectUrl.hash
  ) {
    throw new Error("Invalid OAuth callback")
  }
  return redirectUrl
}

function defaultClientMetadataUrl(): string | undefined {
  const raw = process.env.MIMO_MCP_CLIENT_METADATA_URL?.trim()
  if (!raw) return undefined
  try {
    return safe(new URL(raw)).href
  } catch {
    log.warn("ignoring invalid MIMO_MCP_CLIENT_METADATA_URL")
    return undefined
  }
}

function defaultStorePath(): string {
  return path.join(Global.Path.data, "mcp-auth.json")
}

function defaultRead(): string | undefined {
  try {
    return readFileSync(defaultStorePath(), "utf8")
  } catch {
    return undefined
  }
}

async function defaultWrite(value: string | undefined): Promise<void> {
  const filepath = defaultStorePath()
  if (value === undefined) {
    await rm(filepath, { force: true })
    return
  }
  await mkdir(path.dirname(filepath), { recursive: true })
  const tmp = `${filepath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  try {
    await writeFile(tmp, value, { encoding: "utf8", mode: 0o600 })
    await rename(tmp, filepath)
    if (process.platform !== "win32") {
      await chmod(filepath, 0o600).catch(() => {})
    }
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

/**
 * Default engine browser opener. Waits briefly for immediate spawn errors or
 * non-zero exit codes so callers can surface the manual URL fallback.
 */
async function defaultOpen(url: string): Promise<void> {
  const subprocess = await open(url)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => resolve(), 500)
    subprocess.on("error", (err) => {
      clearTimeout(timer)
      reject(err)
    })
    subprocess.on("exit", (code) => {
      if (code !== null && code !== 0) {
        clearTimeout(timer)
        reject(new Error(`Browser open failed with exit code ${code}`))
      }
    })
  })
}

export function key(name: string, config: Remote): string {
  const o = config.oauth || {}
  return createHash("sha256")
    .update(JSON.stringify([name, config.url, o.clientId, o.scope, o.redirectUri, o.clientSecret]))
    .digest("hex")
}

function withTokens(grant: Grant, tokens: OAuthTokens): Grant {
  if (!tokens.access_token || tokens.token_type.toLowerCase() !== "bearer" || (tokens.expires_in ?? 1) <= 0)
    throw new Error("Invalid OAuth token response")
  const { legacy: _legacy, ...persisted } = grant
  return { ...persisted, tokens, expires: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : undefined }
}

function isGrant(value: unknown): value is Grant {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const tokens = record.tokens as Record<string, unknown> | undefined
  const client = record.client as Record<string, unknown> | undefined
  return (
    typeof record.generation === "string" &&
    typeof record.issuer === "string" &&
    typeof record.endpoint === "string" &&
    !!tokens &&
    typeof tokens.access_token === "string" &&
    !!client &&
    typeof client.client_id === "string"
  )
}

function sameLegacyConfig(entry: LegacyEntry, config: Remote): boolean {
  if (!sameNormalizedUrl(entry.serverUrl, config.url)) return false
  const configClientId = (config.oauth || {}).clientId
  if (configClientId && entry.clientInfo?.clientId && entry.clientInfo.clientId !== configClientId) {
    return false
  }
  return true
}

function isLegacyEntry(value: unknown): value is LegacyEntry {
  if (!value || typeof value !== "object" || Array.isArray(value) || isGrant(value)) return false
  const record = value as Record<string, unknown>
  const tokens = record.tokens as Record<string, unknown> | undefined
  const clientInfo = record.clientInfo as Record<string, unknown> | undefined
  return (
    (!!tokens && typeof tokens.accessToken === "string") ||
    (!!clientInfo && typeof clientInfo.clientId === "string") ||
    typeof record.serverUrl === "string" ||
    typeof record.codeVerifier === "string" ||
    typeof record.oauthState === "string"
  )
}

function legacyExpiresMs(expiresAt?: number): number | undefined {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined
  return expiresAt > 1e12 ? expiresAt : expiresAt * 1000
}

function sameNormalizedUrl(a: string | undefined, b: string): boolean {
  if (!a) return false
  try {
    return normalizeUrl(a) === normalizeUrl(b)
  } catch {
    return a === b
  }
}

function legacyClientInfo(entry: LegacyEntry, configUrl: string): OAuthClientInformationMixed | undefined {
  if (!sameNormalizedUrl(entry.serverUrl, configUrl)) return undefined
  const info = entry.clientInfo
  if (!info?.clientId) return undefined
  if (info.clientSecretExpiresAt && info.clientSecretExpiresAt < Date.now() / 1000) return undefined
  return {
    client_id: info.clientId,
    ...(info.clientSecret ? { client_secret: info.clientSecret } : {}),
    ...(info.clientIdIssuedAt ? { client_id_issued_at: info.clientIdIssuedAt } : {}),
    ...(info.clientSecretExpiresAt ? { client_secret_expires_at: info.clientSecretExpiresAt } : {}),
  }
}

function projectLegacyGrant(name: string, config: Remote, entry: LegacyEntry): Grant | undefined {
  if (!sameNormalizedUrl(entry.serverUrl, config.url)) return undefined
  if (!entry.tokens?.accessToken) return undefined
  const configOAuth = config.oauth || {}
  const storedClient = legacyClientInfo(entry, config.url)
  if (configOAuth.clientId && storedClient?.client_id && storedClient.client_id !== configOAuth.clientId) {
    return undefined
  }
  const clientId = configOAuth.clientId ?? storedClient?.client_id ?? ""
  const clientSecret = configOAuth.clientId ? configOAuth.clientSecret : storedClient?.client_secret
  const client: OAuthClientInformationMixed = {
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    ...(storedClient && "client_id_issued_at" in storedClient && storedClient.client_id_issued_at
      ? { client_id_issued_at: storedClient.client_id_issued_at }
      : {}),
    ...(storedClient && "client_secret_expires_at" in storedClient && storedClient.client_secret_expires_at
      ? { client_secret_expires_at: storedClient.client_secret_expires_at }
      : {}),
  }
  const generation =
    "legacy:" +
    createHash("sha256")
      .update(JSON.stringify([name, normalizeUrl(config.url), clientId]))
      .digest("hex")
      .slice(0, 24)
  return {
    name,
    url: config.url,
    generation,
    client,
    tokens: {
      access_token: entry.tokens.accessToken,
      token_type: "Bearer",
      refresh_token: entry.tokens.refreshToken,
      scope: entry.tokens.scope,
    },
    expires: legacyExpiresMs(entry.tokens.expiresAt),
    issuer: "",
    endpoint: "",
    legacy: true,
  }
}

function isRemoteConfig(value: unknown): value is Remote {
  return (
    !!value &&
    typeof value === "object" &&
    (value as { type?: unknown }).type === "remote" &&
    typeof (value as { url?: unknown }).url === "string"
  )
}

function buildFetchFn(loopback: boolean, signal?: AbortSignal) {
  return (input: string | URL, init?: RequestInit) => {
    const signals = [AbortSignal.timeout(15000)]
    if (signal) signals.push(signal)
    if (init?.signal) signals.push(init.signal)
    return fetch(safe(new URL(input), loopback), { ...init, signal: AbortSignal.any(signals), redirect: "error" })
  }
}

// Engine-native OAuth runtime for remote MCP servers.
// Never cache bearer headers on a transport; always read and refresh per request.
export class RemoteOAuth {
  private stopped = false
  private attempts = new Map<string, Attempt>()
  private refreshes = new Map<string, Promise<Grant>>()
  private invalid = new Set<string>()
  private challenges = new Map<string, ReturnType<typeof sdk.extractWWWAuthenticateParams>>()
  private migratedGenerations = new Map<string, string>()
  private mutations: Promise<void> = Promise.resolve()
  private readonly host: OAuthHost

  constructor(host: OAuthHost = {}, waitBeforeMutate?: Promise<unknown>) {
    this.host = host
    if (waitBeforeMutate) {
      this.mutations = waitBeforeMutate.then(
        () => {},
        () => {},
      )
    }
  }

  private get clientName(): string {
    return this.host.clientName?.trim() || DEFAULT_CLIENT_NAME
  }

  private get clientMetadataUrl(): string | undefined {
    return this.host.clientMetadataUrl ?? defaultClientMetadataUrl()
  }

  private readStore(): string | undefined {
    return this.host.read ? this.host.read() : defaultRead()
  }

  private writeStore(value: string | undefined): Promise<void> {
    return this.host.write ? this.host.write(value) : defaultWrite(value)
  }

  private openBrowser(url: string): Promise<unknown> {
    return this.host.open ? this.host.open(url) : defaultOpen(url)
  }

  private rawAll(): Record<string, unknown> {
    const raw = this.readStore()
    if (!raw) return {}
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
    } catch {
      log.warn("ignoring unreadable oauth credential store")
      return {}
    }
  }

  async configurationChanged(name: string, previous: unknown, next?: unknown) {
    if (!isRemoteConfig(previous) || !enabled(previous)) return
    if (!isRemoteConfig(next) || !enabled(next) || key(name, previous) !== key(name, next)) {
      await this.forget(name, previous)
    } else if (next.enabled === false) {
      this.cancel(name)
    }
  }

  private grantFrom(raw: Record<string, unknown>, name: string, config: Remote): Grant | undefined {
    const current = raw[key(name, config)]
    if (isGrant(current)) return current
    const legacy = raw[name]
    if (isLegacyEntry(legacy)) return projectLegacyGrant(name, config, legacy)
    return undefined
  }

  private grant(name: string, config: Remote) {
    return this.grantFrom(this.rawAll(), name, config)
  }

  generation(name: string, config: Remote) {
    return this.grant(name, config)?.generation
  }

  /**
   * Check whether a client's captured generation still matches the active grant,
   * allowing a live client that started on a legacy entry to continue seamlessly
   * across its one-time in-place migration to a fresh random generation.
   */
  isGenerationCurrent(name: string, config: Remote, candidate: string | undefined): boolean {
    const active = this.generation(name, config)
    if (!candidate || !active) return false
    return candidate === active || this.migratedGenerations.get(candidate) === active
  }

  authorized(name: string, config: Remote) {
    return Boolean(this.grant(name, config))
  }

  expired(name: string, config: Remote) {
    return this.invalid.has(key(name, config))
  }

  authStatus(name: string, config: Remote): "authenticated" | "expired" | "not_authenticated" {
    if (this.expired(name, config)) return "expired"
    const grant = this.grant(name, config)
    if (!grant) return "not_authenticated"
    if (grant.expires && grant.expires <= Date.now() && !grant.tokens.refresh_token) return "expired"
    return "authenticated"
  }

  grantInfo(name: string, config: Remote): StoredGrantSummary | undefined {
    const id = key(name, config)
    const grant = this.grant(name, config)
    if (!grant) return undefined
    return {
      id,
      name: grant.name ?? name,
      url: grant.url ?? config.url,
      clientId: grant.client.client_id,
      hasTokens: Boolean(grant.tokens?.access_token),
      hasRefreshToken: Boolean(grant.tokens?.refresh_token),
      expiresAt: grant.expires,
      issuer: grant.issuer,
    }
  }

  listStored(): StoredGrantSummary[] {
    const out: StoredGrantSummary[] = []
    for (const [id, entry] of Object.entries(this.rawAll())) {
      if (isGrant(entry)) {
        out.push({
          id,
          name: entry.name,
          url: entry.url,
          clientId: entry.client.client_id,
          hasTokens: Boolean(entry.tokens?.access_token),
          hasRefreshToken: Boolean(entry.tokens?.refresh_token),
          expiresAt: entry.expires,
          issuer: entry.issuer,
        })
      } else if (isLegacyEntry(entry) && (entry.tokens?.accessToken || entry.clientInfo?.clientId)) {
        out.push({
          id,
          name: id,
          url: entry.serverUrl,
          clientId: entry.clientInfo?.clientId ?? "",
          hasTokens: Boolean(entry.tokens?.accessToken),
          hasRefreshToken: Boolean(entry.tokens?.refreshToken),
          expiresAt: legacyExpiresMs(entry.tokens?.expiresAt),
          issuer: "",
        })
      }
    }
    return out
  }

  pending(name: string) {
    const attempt = this.attempts.get(name)
    return attempt ? (attempt.url ? "waiting" : "starting") : undefined
  }

  async openUrl(name: string, url: string): Promise<boolean> {
    try {
      await this.openBrowser(url)
      return true
    } catch (error) {
      log.warn("failed to reopen oauth browser", {
        name,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  async reopen(name: string) {
    const url = this.attempts.get(name)?.url
    if (!url) return false
    return this.openUrl(name, url)
  }

  cancel(name: string) {
    const attempt = this.attempts.get(name)
    if (!attempt) return
    this.attempts.delete(name)
    attempt.signal.abort()
    McpOAuthCallback.cancelPending(name)
  }

  async close(opts?: { stopCallback?: boolean }) {
    this.stopped = true
    for (const name of this.attempts.keys()) this.cancel(name)
    if (opts?.stopCallback !== false) {
      await McpOAuthCallback.stopIfIdle()
    }
    await this.mutations
  }

  private mutate(
    id: string,
    change: (current: Grant | undefined, raw: Record<string, unknown>) => Grant | undefined,
    opts?: { abort?: AbortSignal; clearLegacy?: (raw: Record<string, unknown>) => string | undefined },
  ) {
    const task = this.mutations.then(async () => {
      if (this.stopped) throw new Error("MCP runtime stopped")
      const all = this.rawAll()
      const previousRaw = all[id]
      const previous = isGrant(previousRaw) ? previousRaw : undefined
      const legacyKey = opts?.clearLegacy?.(all)
      const previousLegacy = legacyKey && legacyKey !== id ? all[legacyKey] : undefined
      const value = change(previous, all)
      if (value) {
        all[id] = value
      } else {
        delete all[id]
      }
      if (legacyKey && legacyKey !== id && isLegacyEntry(all[legacyKey])) {
        delete all[legacyKey]
      }
      await this.writeStore(Object.keys(all).length ? JSON.stringify(all) : undefined)
      // Roll back inside the same serialized turn so close() setting stopped cannot leave a cancelled grant behind.
      if (opts?.abort?.aborted && value) {
        const latest = this.rawAll()
        const latestAtId = latest[id]
        if (isGrant(latestAtId) && latestAtId.generation === value.generation) {
          if (previousRaw !== undefined) latest[id] = previousRaw
          else delete latest[id]
          if (legacyKey && legacyKey !== id && previousLegacy !== undefined && !(legacyKey in latest)) {
            latest[legacyKey] = previousLegacy
          }
          await this.writeStore(Object.keys(latest).length ? JSON.stringify(latest) : undefined)
        }
        opts.abort.throwIfAborted()
      }
    })
    this.mutations = task.catch(() => {})
    return task
  }

  async forget(name: string, config: Remote) {
    this.cancel(name)
    const id = key(name, config)
    this.invalid.delete(id)
    this.challenges.delete(id)
    await this.mutate(id, () => undefined, {
      clearLegacy: (raw) => {
        const legacy = raw[name]
        return isLegacyEntry(legacy) && (!legacy.serverUrl || sameLegacyConfig(legacy, config)) ? name : undefined
      },
    })
  }

  async forgetByName(name: string) {
    this.cancel(name)
    const task = this.mutations.then(async () => {
      if (this.stopped) throw new Error("MCP runtime stopped")
      const all = this.rawAll()
      let changed = false
      for (const [id, entry] of Object.entries(all)) {
        if (isGrant(entry) && entry.name === name) {
          delete all[id]
          this.invalid.delete(id)
          this.challenges.delete(id)
          changed = true
        }
      }
      if (isLegacyEntry(all[name])) {
        delete all[name]
        changed = true
      }
      if (changed) {
        await this.writeStore(Object.keys(all).length ? JSON.stringify(all) : undefined)
      }
    })
    this.mutations = task.catch(() => {})
    return task
  }

  private async discover(
    name: string,
    config: Remote,
    signal?: AbortSignal,
    stored?: Grant,
    challengeOverride?: ReturnType<typeof sdk.extractWWWAuthenticateParams>,
  ) {
    const url = safe(new URL(config.url), true)
    const loopback = url.protocol === "http:"
    const fetchFn = buildFetchFn(loopback, signal)
    const challenge = challengeOverride ?? this.challenges.get(key(name, config))
    const resourceMetadataUrl =
      challenge?.resourceMetadataUrl ?? (stored?.metadataUrl ? new URL(stored.metadataUrl) : undefined)
    if (resourceMetadataUrl) {
      safe(resourceMetadataUrl, loopback)
      if (resourceMetadataUrl.origin !== url.origin) {
        throw new Error("Invalid OAuth resource metadata origin")
      }
    }
    const {
      authorizationServerUrl,
      authorizationServerMetadata: metadata,
      resourceMetadata,
    } = await sdk.discoverOAuthServerInfo(url, { resourceMetadataUrl, fetchFn })
    const issuer = safe(new URL(authorizationServerUrl), loopback)
    if (
      !metadata ||
      normalizeUrl(metadata.issuer) !== normalizeUrl(issuer) ||
      !metadata.code_challenge_methods_supported?.includes("S256")
    )
      throw new Error("Invalid OAuth server metadata")
    safe(new URL(metadata.authorization_endpoint), loopback)
    safe(new URL(metadata.token_endpoint), loopback)
    const resource = resourceMetadata ? new URL(resourceMetadata.resource) : undefined
    if (
      resource &&
      (resource.origin !== url.origin || !(url.pathname + "/").startsWith(resource.pathname.replace(/\/$/, "") + "/"))
    )
      throw new Error("Invalid OAuth resource")
    if (stored && !stored.legacy) {
      // The SDK swallows RFC 9728 fetch failures and falls back to the server root; do not revoke a grant on transient PRM unavailability.
      if (stored.resource && !resourceMetadata) throw new Error("OAuth resource metadata unavailable")
      if (
        normalizeUrl(stored.issuer) !== normalizeUrl(issuer) ||
        stored.endpoint !== metadata.token_endpoint ||
        stored.resource !== resource?.href
      )
        throw new LoginRequired()
    }
    const scope = (config.oauth || {}).scope || challenge?.scope || resourceMetadata?.scopes_supported?.join(" ")
    return { issuer, metadata, resource, scope, fetchFn, metadataUrl: resourceMetadataUrl?.href }
  }

  async discoverMetadata(
    name: string,
    config: Remote,
    opts?: AbortSignal | { signal?: AbortSignal; wwwAuthenticate?: string | null },
  ) {
    const signal = opts instanceof AbortSignal ? opts : opts?.signal
    const wwwAuth = opts instanceof AbortSignal ? undefined : opts?.wwwAuthenticate
    const challenge = wwwAuth
      ? sdk.extractWWWAuthenticateParams(new Response(null, { status: 401, headers: { "www-authenticate": wwwAuth } }))
      : undefined
    const { issuer, metadata, resource, scope } = await this.discover(name, config, signal, undefined, challenge)
    return {
      issuer: issuer.href,
      authorizationEndpoint: metadata.authorization_endpoint,
      tokenEndpoint: metadata.token_endpoint,
      registrationEndpoint: metadata.registration_endpoint,
      supportsCimd: metadata.client_id_metadata_document_supported === true,
      supportsDcr: Boolean(metadata.registration_endpoint),
      supportsPkceS256: metadata.code_challenge_methods_supported?.includes("S256") === true,
      resource: resource?.href,
      scope,
    }
  }

  /**
   * Prepare an OAuth PKCE authorization request. Resolves and validates the client
   * registration strategy BEFORE binding any loopback port. Acquires a ref-counted
   * callback lease and rolls it back if registration, authorization, or cancellation fails.
   */
  async prepareAuth(
    name: string,
    config: Remote,
    opts?: { mode?: Registration; bindCallback?: boolean; signal?: AbortSignal },
  ): Promise<PreparedAuth> {
    const mode = opts?.mode ?? "auto"
    const bindCallback = opts?.bindCallback !== false
    const signal = opts?.signal
    const { issuer, metadata, resource, scope, fetchFn, metadataUrl } = await this.discover(name, config, signal)
    const options = config.oauth || {}

    const configuredRedirect = options.redirectUri ? validateRedirectUrl(options.redirectUri) : undefined
    const cimd = this.clientMetadataUrl
    const choice = registration(mode, {
      clientId: options.clientId,
      cimd,
      supportsCimd: metadata.client_id_metadata_document_supported === true,
      dcr: !!metadata.registration_endpoint,
    })
    if (!choice) throw new LoginRequired(true)
    if (choice === dynamicRegistration && !bindCallback) {
      // Passive 401 detection must not execute DCR side effects or hold a loopback port.
      throw new LoginRequired(false)
    }
    if (choice === cimd) safe(new URL(choice))
    signal?.throwIfAborted()

    let redirectUrl: URL
    let releaseCallback: (() => Promise<void>) | undefined
    if (!bindCallback) {
      redirectUrl = configuredRedirect ?? new URL(callback)
    } else if (configuredRedirect) {
      const lease = await McpOAuthCallback.acquire(configuredRedirect.href)
      redirectUrl = new URL(lease.url)
      releaseCallback = lease.release
    } else if (choice === dynamicRegistration) {
      // DCR registers the exact redirect_uri dynamically, so ephemeral fallback is safe when 19876 is busy.
      const lease = await McpOAuthCallback.acquire(undefined, { allowFallback: true })
      redirectUrl = new URL(lease.url)
      releaseCallback = lease.release
    } else {
      // Pre-registered clients and CIMD declare fixed redirect_uris; do not silently switch to a random port.
      const lease = await McpOAuthCallback.acquire(callback)
      redirectUrl = new URL(lease.url)
      releaseCallback = lease.release
    }

    try {
      signal?.throwIfAborted()
      const state = randomBytes(32).toString("hex")
      const expectedDefaultRedirect = configuredRedirect?.href ?? callback
      const rawLegacy = this.rawAll()[name]
      const reusableLegacyClient =
        choice === dynamicRegistration && redirectUrl.href === expectedDefaultRedirect && isLegacyEntry(rawLegacy)
          ? legacyClientInfo(rawLegacy, config.url)
          : undefined
      const client: OAuthClientInformationMixed =
        choice === dynamicRegistration
          ? (reusableLegacyClient ??
            (await sdk.registerClient(issuer, {
              metadata,
              fetchFn,
              clientMetadata: {
                client_name: this.clientName,
                redirect_uris: [redirectUrl.href],
                grant_types: ["authorization_code", "refresh_token"],
                response_types: ["code"],
                token_endpoint_auth_method: "none",
                scope,
              },
            })))
          : {
              client_id: choice,
              ...(choice === options.clientId && options.clientSecret ? { client_secret: options.clientSecret } : {}),
            }

      const { authorizationUrl, codeVerifier } = await sdk.startAuthorization(issuer, {
        metadata,
        clientInformation: client,
        state,
        redirectUrl,
        resource,
        scope,
      })
      signal?.throwIfAborted()

      return {
        name,
        config,
        issuer,
        metadata,
        client,
        codeVerifier,
        redirectUrl,
        authorizationUrl,
        oauthState: state,
        resource,
        metadataUrl,
        releaseCallback,
      }
    } catch (error) {
      await releaseCallback?.().catch(() => {})
      throw error
    }
  }

  /**
   * Exchange an authorization code for tokens using a previously prepared PKCE attempt
   * and persist the rotating grant. When `shouldCommit` returns false inside the serialized
   * write turn, the grant is rejected before touching credential storage.
   */
  async exchangePrepared(
    prepared: PreparedAuth,
    authorizationCode: string,
    opts?: AbortSignal | { signal?: AbortSignal; shouldCommit?: () => boolean },
  ): Promise<Grant> {
    const signal = opts instanceof AbortSignal ? opts : opts?.signal
    const shouldCommit = opts instanceof AbortSignal ? undefined : opts?.shouldCommit
    const id = key(prepared.name, prepared.config)
    const generation = randomBytes(16).toString("hex")
    const loopback = safe(new URL(prepared.config.url), true).protocol === "http:"
    const fetchFn = buildFetchFn(loopback, signal)
    let tokens: OAuthTokens
    try {
      tokens = await sdk.exchangeAuthorization(prepared.issuer, {
        metadata: prepared.metadata,
        clientInformation: prepared.client,
        authorizationCode,
        codeVerifier: prepared.codeVerifier,
        redirectUri: prepared.redirectUrl,
        resource: prepared.resource,
        fetchFn,
      })
    } catch (error) {
      const code = (error as { errorCode?: string } | null)?.errorCode ?? ""
      if (
        (code === "invalid_client" || code === "unauthorized_client") &&
        isLegacyEntry(this.rawAll()[prepared.name])
      ) {
        // Drop stale cached legacy DCR clientInfo so the next login re-registers cleanly.
        await this.mutate(id, (current) => current, {
          clearLegacy: (raw) => {
            const legacy = raw[prepared.name]
            return isLegacyEntry(legacy) &&
              legacy.clientInfo?.clientId === prepared.client.client_id &&
              sameLegacyConfig(legacy, prepared.config)
              ? prepared.name
              : undefined
          },
        }).catch(() => {})
      }
      throw error
    }
    let saved!: Grant
    await this.mutate(
      id,
      () => {
        signal?.throwIfAborted()
        if (shouldCommit && !shouldCommit()) {
          throw new Error("OAuth attempt superseded")
        }
        saved = withTokens(
          {
            name: prepared.name,
            url: prepared.config.url,
            client: prepared.client,
            tokens,
            generation,
            issuer: prepared.issuer.href,
            endpoint: prepared.metadata.token_endpoint,
            resource: prepared.resource?.href,
            metadataUrl: prepared.metadataUrl,
          },
          tokens,
        )
        return saved
      },
      {
        abort: signal,
        clearLegacy: (raw) => {
          const legacy = raw[prepared.name]
          return isLegacyEntry(legacy) && (!legacy.serverUrl || sameLegacyConfig(legacy, prepared.config))
            ? prepared.name
            : undefined
        },
      },
    )
    this.invalid.delete(id)
    this.challenges.delete(id)
    return saved
  }

  async login(name: string, config: Remote, mode: Registration = "auto", opts?: AbortSignal | LoginOptions) {
    const options: LoginOptions = opts instanceof AbortSignal ? { signal: opts } : (opts ?? {})
    const externalSignal = options.signal
    if (this.stopped || this.attempts.has(name) || externalSignal?.aborted) throw new Error("OAuth login is unavailable")
    const attempt: Attempt = { signal: new AbortController() }
    const signal = attempt.signal.signal
    const onExternalAbort = () => {
      if (this.attempts.get(name) === attempt) this.cancel(name)
    }
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true })
    this.attempts.set(name, attempt)
    let releaseCallback: (() => Promise<void>) | undefined
    try {
      const prepared = await this.prepareAuth(name, config, { mode, bindCallback: true, signal })
      releaseCallback = prepared.releaseCallback
      signal.throwIfAborted()
      const pending = McpOAuthCallback.waitForCallback(prepared.oauthState, name)
      attempt.url = prepared.authorizationUrl.href
      if (options.noBrowser) {
        options.onBrowserOpenFailed?.(attempt.url)
        this.host.onBrowserOpenFailed?.(name, attempt.url)
      } else {
        // The OS can refuse the first open. Keep the same PKCE attempt available for a manual retry.
        const urlToOpen = attempt.url
        void this.openBrowser(urlToOpen).catch(() => {
          options.onBrowserOpenFailed?.(urlToOpen)
          this.host.onBrowserOpenFailed?.(name, urlToOpen)
        })
      }
      const authorizationCode = await pending
      attempt.url = undefined
      signal.throwIfAborted()
      await this.exchangePrepared(prepared, authorizationCode, signal)
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort)
      if (this.attempts.get(name) === attempt) this.cancel(name)
      await releaseCallback?.().catch(() => {})
    }
  }

  private refresh(name: string, config: Remote, grant: Grant) {
    const id = key(name, config)
    const flight = id + ":" + grant.generation
    const pending = this.refreshes.get(flight)
    if (pending) return pending
    const task = this.rotate(name, config, grant).finally(() => this.refreshes.delete(flight))
    this.refreshes.set(flight, task)
    return task
  }

  private async rotate(name: string, config: Remote, grant: Grant) {
    const id = key(name, config)
    const current = this.grant(name, config)
    if (!current || current.generation !== grant.generation) throw new LoginRequired()
    if (current.tokens.access_token !== grant.tokens.access_token) return current
    try {
      if (!grant.tokens.refresh_token || !grant.client.client_id) throw new LoginRequired()
      const { issuer, metadata, resource, fetchFn, metadataUrl } = await this.discover(name, config, undefined, grant)
      const tokens = await sdk.refreshAuthorization(issuer, {
        metadata,
        resource,
        fetchFn,
        clientInformation: grant.client,
        refreshToken: grant.tokens.refresh_token,
      })
      const nextGeneration = grant.legacy ? randomBytes(16).toString("hex") : grant.generation
      const next = withTokens(
        {
          ...grant,
          generation: nextGeneration,
          name: grant.name ?? name,
          url: grant.url ?? config.url,
          issuer: issuer.href,
          endpoint: metadata.token_endpoint,
          resource: resource?.href,
          metadataUrl: metadataUrl ?? grant.metadataUrl,
        },
        tokens,
      )
      let mappedLegacy = false
      try {
        await this.mutate(
          id,
          (latest, raw) => {
            const active = latest ?? this.grantFrom(raw, name, config)
            if (active?.generation !== grant.generation || active.tokens.refresh_token !== grant.tokens.refresh_token)
              throw new LoginRequired()
            if (grant.legacy) {
              // Publish the migration alias BEFORE writeStore() makes nextGeneration observable.
              this.migratedGenerations.set(grant.generation, nextGeneration)
              mappedLegacy = true
            }
            return next
          },
          {
            clearLegacy: (raw) => (grant.legacy && isLegacyEntry(raw[name]) ? name : undefined),
          },
        )
      } catch (err) {
        if (mappedLegacy && this.migratedGenerations.get(grant.generation) === nextGeneration) {
          this.migratedGenerations.delete(grant.generation)
        }
        throw err
      }
      return next
    } catch (error) {
      const code = (error as { errorCode?: string }).errorCode ?? ""
      if (!(error instanceof LoginRequired) && !TERMINAL_REFRESH_ERRORS.has(code))
        throw new Error("OAuth refresh unavailable", { cause: error })
      await this.mutate(
        id,
        (latest, raw) => {
          const active = latest ?? this.grantFrom(raw, name, config)
          if (active?.generation !== grant.generation || active.tokens.access_token !== grant.tokens.access_token)
            return latest
          this.invalid.add(id)
          return undefined
        },
        {
          clearLegacy: (raw) => {
            if (!grant.legacy || isGrant(raw[id]) || !isLegacyEntry(raw[name])) return undefined
            const active = projectLegacyGrant(name, config, raw[name])
            return active?.generation === grant.generation && active.tokens.access_token === grant.tokens.access_token
              ? name
              : undefined
          },
        },
      )
      throw new LoginRequired()
    }
  }

  transport(name: string, config: Remote, opts?: { mode?: Registration }) {
    const capturedGeneration = this.generation(name, config)
    const mode = opts?.mode ?? "auto"
    const matchesCaptured = (candidate: string | undefined) => {
      if (capturedGeneration === undefined) return candidate === undefined
      if (candidate === undefined) return false
      return candidate === capturedGeneration || this.migratedGenerations.get(capturedGeneration) === candidate
    }
    return async (input: string | URL, init?: RequestInit) => {
      const id = key(name, config)
      let grant = this.grant(name, config)
      if (!matchesCaptured(grant?.generation)) throw new LoginRequired()
      if (grant?.expires && grant.expires <= Date.now() + 5000) grant = await this.refresh(name, config, grant)
      const allowedOrigin = new URL(config.url).origin
      const send = async (active?: Grant) => {
        if (!active) {
          return fetch(input, { ...init, redirect: init?.redirect ?? "follow" })
        }
        let currentUrl = new URL(input)
        let currentInit: RequestInit = { ...init, redirect: "manual" }
        const maxRedirects = 5
        for (let hop = 0; hop <= maxRedirects; hop++) {
          if (!matchesCaptured(active.generation) || !matchesCaptured(this.generation(name, config)))
            throw new LoginRequired()
          if (currentUrl.origin !== allowedOrigin) throw new Error("Invalid MCP origin")
          const headers = new Headers(currentInit.headers)
          headers.set("Authorization", "Bearer " + active.tokens.access_token)
          const res = await fetch(currentUrl, { ...currentInit, headers, redirect: "manual" })
          const location = res.headers.get("location")
          if (![301, 302, 303, 307, 308].includes(res.status) || !location) return res
          await res.body?.cancel()
          if (hop === maxRedirects) throw new Error("Too many MCP redirects")
          const nextUrl = new URL(location, currentUrl)
          if (nextUrl.origin !== allowedOrigin) throw new Error("Invalid MCP origin")
          currentUrl = nextUrl
          const method = (currentInit.method ?? "GET").toUpperCase()
          if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
            const nextHeaders = new Headers(currentInit.headers)
            nextHeaders.delete("content-type")
            nextHeaders.delete("content-length")
            currentInit = { ...currentInit, method: "GET", body: undefined, headers: nextHeaders }
          }
        }
        throw new Error("Too many MCP redirects")
      }
      const response = await send(grant)
      if (response.status !== 401) return response
      const challenge = sdk.extractWWWAuthenticateParams(response)
      const trustedMetadataUrl =
        challenge.resourceMetadataUrl && challenge.resourceMetadataUrl.origin === allowedOrigin
          ? challenge.resourceMetadataUrl
          : undefined
      if (trustedMetadataUrl || challenge.scope) {
        const prev = this.challenges.get(id)
        this.challenges.set(id, {
          ...prev,
          ...(trustedMetadataUrl ? { resourceMetadataUrl: trustedMetadataUrl } : {}),
          ...(challenge.scope ? { scope: challenge.scope } : {}),
          ...(challenge.error ? { error: challenge.error } : {}),
        })
      }
      await response.body?.cancel()
      if (!grant) {
        if (this.invalid.has(id)) throw new LoginRequired()
        const prepared = await this.prepareAuth(name, config, {
          mode,
          bindCallback: false,
          signal: init?.signal ?? undefined,
        })
        throw new LoginRequired(false, prepared)
      }
      const next = await this.refresh(name, config, grant)
      // Never repeat a tool invocation, even if an upstream server rejected it with 401.
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        let method: string | undefined
        if (typeof init?.body === "string") {
          try {
            const parsed = JSON.parse(init.body)
            if (parsed && typeof parsed === "object" && typeof parsed.method === "string") method = parsed.method
          } catch {}
        }
        if (!method || !RETRYABLE_POST_METHODS.has(method))
          throw new Error("OAuth refreshed. Retry the tool explicitly.")
      }
      const retried = await send(next)
      if (retried.status !== 401) return retried
      await retried.body?.cancel()
      await this.mutate(id, (current) => {
        if (current?.generation !== next.generation || current.tokens.access_token !== next.tokens.access_token)
          return current
        this.invalid.add(id)
        return undefined
      })
      throw new LoginRequired()
    }
  }
}

let activeRuntime: RemoteOAuth | undefined
const resetListeners = new Set<() => Promise<void> | void>()

function notifyResetListeners(): Promise<void> {
  const tasks: Promise<unknown>[] = []
  for (const listener of resetListeners) {
    try {
      const res = listener()
      if (res) tasks.push(res.catch(() => {}))
    } catch {}
  }
  return tasks.length ? Promise.allSettled(tasks).then(() => {}) : Promise.resolve()
}

/**
 * Engine-native MCP OAuth runtime. Works out of the box with engine defaults
 * (file store, system browser, MiMoCode client name); embedders may optionally
 * override host ports via `McpOAuth.configure(...)`.
 */
export namespace McpOAuth {
  export function current(): RemoteOAuth {
    return (activeRuntime ??= new RemoteOAuth())
  }

  /** Register a cleanup hook invoked when the OAuth runtime is replaced or reset. */
  export function onReset(listener: () => Promise<void> | void): () => void {
    resetListeners.add(listener)
    return () => {
      resetListeners.delete(listener)
    }
  }

  export function configure(host: OAuthHost): RemoteOAuth {
    const previous = activeRuntime
    const draining = Promise.allSettled([
      notifyResetListeners(),
      previous ? previous.close({ stopCallback: false }) : Promise.resolve(),
    ])
    activeRuntime = new RemoteOAuth(host, draining)
    return activeRuntime
  }

  export async function close(): Promise<void> {
    await notifyResetListeners()
    await activeRuntime?.close()
  }

  export async function reset(): Promise<void> {
    const prev = activeRuntime
    activeRuntime = undefined
    await notifyResetListeners()
    await prev?.close()
  }

  export function configurationChanged(name: string, previous: unknown, next?: unknown): Promise<void> {
    return current().configurationChanged(name, previous, next)
  }

  export function grantKey(name: string, config: ConfigMCP.Remote): string {
    return key(name, config)
  }
}
