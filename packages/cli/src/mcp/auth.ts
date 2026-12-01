import path from "path"
import { randomUUID } from "node:crypto"
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import z from "zod"
import { Global } from "../global"
import { Effect, Layer, Context } from "effect"
import { Flock } from "@mimo-ai/shared/util/flock"

export const Tokens = z.object({
  accessToken: z.string(),
  refreshToken: z.string().optional(),
  expiresAt: z.number().optional(),
  scope: z.string().optional(),
})
export type Tokens = z.infer<typeof Tokens>

export const ClientInfo = z.object({
  clientId: z.string(),
  clientSecret: z.string().optional(),
  clientIdIssuedAt: z.number().optional(),
  clientSecretExpiresAt: z.number().optional(),
})
export type ClientInfo = z.infer<typeof ClientInfo>

export const Entry = z.object({
  tokens: Tokens.optional(),
  clientInfo: ClientInfo.optional(),
  codeVerifier: z.string().optional(),
  oauthState: z.string().optional(),
  serverUrl: z.string().optional(),
})
export type Entry = z.infer<typeof Entry>

const filepath = path.join(Global.Path.data, "mcp-auth.json")
const lockDir = path.join(Global.Path.data, "locks")
const StoredEntry = Entry.passthrough()
const StoredAuth = z.record(z.string(), StoredEntry)
type AuthFile = Record<string, Entry>

function readAuth(): AuthFile {
  let text: string
  try {
    text = readFileSync(filepath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return Object.create(null)
    throw error
  }
  const data: unknown = JSON.parse(text)
  StoredAuth.parse(data)
  return Object.assign(Object.create(null), data)
}

function writeAuth(data: AuthFile) {
  const temporary = `${filepath}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: "wx" })
    renameSync(temporary, filepath)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function withAuthStore<T>(use: (data: AuthFile) => T): Promise<T> {
  // CLI and embedded hosts sharing the data directory must also share its lock.
  return Flock.withLock("mcp-auth", async () => use(readAuth()), { dir: lockDir })
}

function writeEntry(data: AuthFile, name: string, entry: Entry | undefined) {
  if (!entry && !(name in data)) return
  const next: AuthFile = Object.assign(Object.create(null), data)
  if (entry) next[name] = entry
  else delete next[name]
  writeAuth(next)
  if (entry) data[name] = entry
  else delete data[name]
}

function changeEntry(name: string, change: (entry: Entry | undefined) => Entry | undefined) {
  return withAuthStore((data) => writeEntry(data, name, change(data[name])))
}

export interface HostMcpCredentials {
  snapshot(name: string): string | null
  validate(name: string, serverUrl: string): boolean
  promote(input: { from: string; to: string; serverUrl: string }): void
  restore(name: string, snapshot: string | null): void
  remove(name: string): void
}

/** Embedded capability for hosts with their own synchronous installation journal. */
export const HostMcpAuth = {
  withCredentials<T>(use: (credentials: HostMcpCredentials) => T): Promise<T> {
    return withAuthStore((data) => {
      let active = true
      const checkScope = () => {
        if (!active) throw new Error("MCP credential lease has ended")
      }
      const validate = (name: string, serverUrl: string) => {
        checkScope()
        const entry = data[name]
        return entry?.serverUrl === serverUrl && !!entry.tokens?.accessToken
      }
      try {
        return use({
          snapshot(name) {
            checkScope()
            const entry = data[name]
            return entry ? JSON.stringify(entry) : null
          },
          validate,
          promote({ from, to, serverUrl }) {
            if (!validate(from, serverUrl)) throw new Error("plugin_oauth_candidate_not_authenticated")
            writeEntry(data, to, data[from])
          },
          restore(name, snapshot) {
            checkScope()
            const entry: unknown = snapshot === null ? undefined : JSON.parse(snapshot)
            if (snapshot !== null) StoredEntry.parse(entry)
            writeEntry(data, name, entry as Entry | undefined)
          },
          remove(name) {
            checkScope()
            writeEntry(data, name, undefined)
          },
        })
      } finally {
        active = false
      }
    })
  },
}

export interface Interface {
  readonly all: () => Effect.Effect<Record<string, Entry>>
  readonly get: (mcpName: string) => Effect.Effect<Entry | undefined>
  readonly getForUrl: (mcpName: string, serverUrl: string) => Effect.Effect<Entry | undefined>
  readonly set: (mcpName: string, entry: Entry, serverUrl?: string) => Effect.Effect<void>
  readonly remove: (mcpName: string) => Effect.Effect<void>
  readonly updateTokens: (mcpName: string, tokens: Tokens, serverUrl?: string) => Effect.Effect<void>
  readonly clearTokens: (mcpName: string) => Effect.Effect<void>
  readonly updateClientInfo: (mcpName: string, clientInfo: ClientInfo, serverUrl?: string) => Effect.Effect<void>
  readonly clearClientInfo: (mcpName: string) => Effect.Effect<void>
  readonly updateCodeVerifier: (mcpName: string, codeVerifier: string) => Effect.Effect<void>
  readonly clearCodeVerifier: (mcpName: string) => Effect.Effect<void>
  readonly updateOAuthState: (mcpName: string, oauthState: string) => Effect.Effect<void>
  readonly getOAuthState: (mcpName: string) => Effect.Effect<string | undefined>
  readonly clearOAuthState: (mcpName: string) => Effect.Effect<void>
  readonly isTokenExpired: (mcpName: string) => Effect.Effect<boolean | null>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/McpAuth") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const all = Effect.fn("McpAuth.all")(() =>
      Effect.try({ try: readAuth, catch: (error) => error }).pipe(Effect.orDie),
    )
    const change = (mcpName: string, update: (entry: Entry | undefined) => Entry | undefined) =>
      Effect.tryPromise({ try: () => changeEntry(mcpName, update), catch: (error) => error }).pipe(Effect.orDie)

    const get = Effect.fn("McpAuth.get")(function* (mcpName: string) {
      const data = yield* all()
      return data[mcpName]
    })

    const getForUrl = Effect.fn("McpAuth.getForUrl")(function* (mcpName: string, serverUrl: string) {
      const entry = yield* get(mcpName)
      if (!entry) return undefined
      if (!entry.serverUrl) return undefined
      if (entry.serverUrl !== serverUrl) return undefined
      return entry
    })

    const set = Effect.fn("McpAuth.set")((mcpName: string, entry: Entry, serverUrl?: string) =>
      change(mcpName, () => (serverUrl ? { ...entry, serverUrl } : entry)),
    )
    const remove = Effect.fn("McpAuth.remove")((mcpName: string) => change(mcpName, () => undefined))

    const updateField = <K extends keyof Entry>(field: K, spanName: string) =>
      Effect.fn(`McpAuth.${spanName}`)((mcpName: string, value: NonNullable<Entry[K]>, serverUrl?: string) =>
        change(mcpName, (entry) => ({ ...entry, ...(serverUrl ? { serverUrl } : {}), [field]: value })),
      )

    const clearField = <K extends keyof Entry>(field: K, spanName: string) =>
      Effect.fn(`McpAuth.${spanName}`)((mcpName: string) =>
        change(mcpName, (entry) => {
          if (!entry) return undefined
          delete entry[field]
          return entry
        }),
      )

    const updateTokens = updateField("tokens", "updateTokens")
    const updateClientInfo = updateField("clientInfo", "updateClientInfo")
    const updateCodeVerifier = updateField("codeVerifier", "updateCodeVerifier")
    const updateOAuthState = updateField("oauthState", "updateOAuthState")
    const clearTokens = clearField("tokens", "clearTokens")
    const clearClientInfo = clearField("clientInfo", "clearClientInfo")
    const clearCodeVerifier = clearField("codeVerifier", "clearCodeVerifier")
    const clearOAuthState = clearField("oauthState", "clearOAuthState")

    const getOAuthState = Effect.fn("McpAuth.getOAuthState")(function* (mcpName: string) {
      const entry = yield* get(mcpName)
      return entry?.oauthState
    })

    const isTokenExpired = Effect.fn("McpAuth.isTokenExpired")(function* (mcpName: string) {
      const entry = yield* get(mcpName)
      if (!entry?.tokens) return null
      if (!entry.tokens.expiresAt) return false
      return entry.tokens.expiresAt < Date.now() / 1000
    })

    return Service.of({
      all,
      get,
      getForUrl,
      set,
      remove,
      updateTokens,
      clearTokens,
      updateClientInfo,
      clearClientInfo,
      updateCodeVerifier,
      clearCodeVerifier,
      updateOAuthState,
      getOAuthState,
      clearOAuthState,
      isTokenExpired,
    })
  }),
)

export const defaultLayer = layer

export * as McpAuth from "./auth"
