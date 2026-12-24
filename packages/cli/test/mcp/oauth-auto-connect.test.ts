import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { MCP } from "../../src/mcp"
import { McpOAuth } from "../../src/mcp/remote-oauth"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(MCP.defaultLayer, CrossSpawnSpawner.defaultLayer))

function createOAuthServer(opts?: { supportDcr?: boolean }) {
  const supportDcr = opts?.supportDcr ?? true
  let registeredClientName: string | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { origin, pathname } = new URL(request.url)
      if (pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] })
      }
      if (pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          ...(supportDcr ? { registration_endpoint: `${origin}/register` } : {}),
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        })
      }
      if (pathname === "/register" && request.method === "POST") {
        const body = (await request.json()) as { client_name?: string; redirect_uris?: string[] }
        registeredClientName = body.client_name
        return Response.json({
          client_id: "dcr-client-1",
          redirect_uris: body.redirect_uris ?? [],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        })
      }
      if (pathname === "/token") {
        return Response.json({ access_token: "native-token", token_type: "Bearer", expires_in: 3600 })
      }
      if (request.headers.get("authorization") !== "Bearer native-token") {
        return new Response(null, { status: 401 })
      }
      if (request.method !== "POST") return new Response(null, { status: 405 })
      const msg = (await request.json()) as { id?: number; method: string }
      if (msg.id == null) return new Response(null, { status: 202 })
      const result =
        msg.method === "initialize"
          ? {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "native-oauth-server", version: "1" },
            }
          : { tools: [{ name: "ping", inputSchema: { type: "object", properties: {} } }] }
      return Response.json({ jsonrpc: "2.0", id: msg.id, result })
    },
  })
  return {
    server,
    get registeredClientName() {
      return registeredClientName
    },
  }
}

it.live("engine-native OAuth works out of the box without host configure, defaults client_name to MiMoCode, and supports startAuth + finishAuth", () =>
  Effect.gen(function* () {
    const srv = yield* Effect.acquireRelease(
      Effect.sync(() => createOAuthServer({ supportDcr: true })),
      (item) => Effect.promise(() => item.server.stop(true)),
    )
    yield* Effect.addFinalizer(() => Effect.promise(() => McpOAuth.reset()))
    yield* Effect.promise(() => McpOAuth.reset())

    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service
        const added = yield* mcp.add("native-dcr", {
          type: "remote",
          url: `${srv.server.url.origin}/mcp`,
        })
        const statuses = added.status as Record<string, MCP.Status>
        expect(statuses["native-dcr"]?.status).toBe("needs_auth")
        expect(yield* mcp.getAuthStatus("native-dcr")).toBe("not_authenticated")

        const started = yield* mcp.startAuth("native-dcr", "dcr")
        expect(started.authorizationUrl).toContain(`${srv.server.url.origin}/authorize`)
        expect(started.oauthState).toHaveLength(64)
        expect(srv.registeredClientName).toBe("MiMoCode")

        const finished = yield* mcp.finishAuth("native-dcr", "auth-code-123")
        expect(finished).toEqual({ status: "connected", oauth: true })
        expect(yield* mcp.hasStoredTokens("native-dcr")).toBe(true)
        expect(yield* mcp.getAuthStatus("native-dcr")).toBe("authenticated")
        expect(yield* mcp.oauthTools!("native-dcr")).toEqual([{ name: "ping", description: undefined }])

        yield* mcp.removeAuth("native-dcr")
        expect(yield* mcp.hasStoredTokens("native-dcr")).toBe(false)
        expect(yield* mcp.getAuthStatus("native-dcr")).toBe("not_authenticated")
      }),
    )
  }),
)

it.live("first connect reports needs_client_registration when server supports neither CIMD nor DCR and no clientId is configured", () =>
  Effect.gen(function* () {
    const srv = yield* Effect.acquireRelease(
      Effect.sync(() => createOAuthServer({ supportDcr: false })),
      (item) => Effect.promise(() => item.server.stop(true)),
    )
    yield* Effect.addFinalizer(() => Effect.promise(() => McpOAuth.reset()))
    yield* Effect.promise(() => McpOAuth.reset())

    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service
        const added = yield* mcp.add("no-dcr", {
          type: "remote",
          url: `${srv.server.url.origin}/mcp`,
        })
        const statuses = added.status as Record<string, MCP.Status>
        expect(statuses["no-dcr"]?.status).toBe("needs_client_registration")
      }),
    )
  }),
)
