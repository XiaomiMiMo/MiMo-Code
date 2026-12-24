import { expect, spyOn } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { MCP } from "../../src/mcp"
import { EffectBridge } from "../../src/effect"
import { McpOAuth } from "../../src/mcp/remote-oauth"
import { ManagedClient } from "../../src/mcp/managed-client"
import { McpOAuthCallback } from "../../src/mcp/oauth-callback"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(MCP.defaultLayer, CrossSpawnSpawner.defaultLayer))

it.live("startAuth closes no-redirect probes without replacing the active MCP connection", () =>
  Effect.gen(function* () {
    const clients: ManagedClient[] = []
    const original = ManagedClient.prototype.connect
    // Observe ownership while keeping the real SDK and HTTP transport in use.
    const connect = spyOn(ManagedClient.prototype, "connect").mockImplementation(function (
      this: ManagedClient,
      ...args
    ) {
      clients.push(this)
      return original.apply(this, args)
    })
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        connect.mockRestore()
        await Promise.all(clients.map((client) => client.close()))
        await McpOAuthCallback.stop()
      }),
    )
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            if (request.method !== "POST") return new Response(null, { status: 405 })
            const message = await request.json()
            if (message.id == null) return new Response(null, { status: 202 })
            const result =
              message.method === "initialize"
                ? {
                    protocolVersion: "2024-11-05",
                    capabilities: { tools: {} },
                    serverInfo: { name: "test-server", version: "1" },
                  }
                : { tools: [] }
            return Response.json({ jsonrpc: "2.0", id: message.id, result })
          },
        }),
      ),
      (server) => Effect.promise(() => server.stop(true)),
    )

    yield* provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            `${dir}/mimocode.json`,
            JSON.stringify({ mcp: { example: { type: "remote", url: `${server.url}mcp` } } }),
          ),
        )
        const mcp = yield* MCP.Service
        const active = (yield* mcp.clients()).example!
        expect(active.transport).toBeDefined()

        for (let i = 0; i < 2; i++) {
          const result = yield* mcp.startAuth("example")
          expect(result).toEqual({ authorizationUrl: "", oauthState: expect.any(String) })
          expect(clients).toHaveLength(i + 2)
          expect(clients.at(-1)!.transport).toBeUndefined()
          expect((yield* mcp.clients()).example).toBe(active)
          expect(active.transport).toBeDefined()
        }

        yield* mcp.disconnect("example")
        expect(active.transport).toBeUndefined()
      }),
    )
    expect(clients.every((client) => client.transport == null)).toBe(true)
  }),
)

// Real MCP transport rejects an expired grant. The UI asks the engine for this session only.
it.live("a rejected tool is never replayed and only its calling session gets the reconnect prompt", () =>
  Effect.gen(function* () {
    let stored: string | undefined
    let calls = 0
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { origin, pathname } = new URL(request.url)
        if (pathname === "/.well-known/oauth-protected-resource/mcp")
          return Response.json({ resource: origin + "/mcp", authorization_servers: [origin] })
        if (pathname === "/.well-known/oauth-authorization-server")
          return Response.json({
            issuer: origin,
            authorization_endpoint: origin + "/auth",
            token_endpoint: origin + "/token",
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          })
        if (pathname === "/token") return Response.json({ access_token: "test-access", token_type: "Bearer" })
        if (request.method !== "POST") return new Response(null, { status: 405 })
        const msg = (await request.json()) as { id?: number; method: string }
        if (msg.method === "tools/call") calls++
        if (!request.headers.has("authorization") || msg.method === "tools/call")
          return new Response(null, { status: 401 })
        if (msg.id == null) return new Response(null, { status: 202 })
        const result =
          msg.method === "initialize"
            ? {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "example", version: "1" },
              }
            : { tools: [{ name: "save", inputSchema: { type: "object" } }] }
        return Response.json({ jsonrpc: "2.0", id: msg.id, result })
      },
    })
    McpOAuth.configure({
      read: () => stored,
      write: async (value) => {
        stored = value
      },
      async open(url) {
        const query = new URL(url).searchParams
        await fetch(query.get("redirect_uri") + "?code=ok&state=" + query.get("state"))
      },
    })
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await McpOAuth.reset()
        await server.stop(true)
      }),
    )
    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service
        yield* mcp.add("library", { type: "remote", url: server.url.origin + "/mcp", oauth: { clientId: "example" } })
        expect((yield* mcp.status()).library?.status).toBe("needs_auth")
        expect(yield* mcp.authenticate("library")).toEqual({ status: "connected", oauth: true })
        expect(yield* mcp.oauthTools!("library")).toMatchObject([{ name: "save" }])
        const context = { sessionId: "ses_example", turnId: "turn_example", actorId: "main" }
        const tools = yield* mcp.tools(context)
        const execute = tools.library_save!.execute!
        yield* Effect.promise(async () => {
          await expect(Promise.resolve(execute({}, { toolCallId: "call_example", messages: [] }))).rejects.toThrow()
        })
        expect(calls).toBe(1)
        expect(yield* mcp.oauthIncident!("ses_other")).toBeUndefined()
        expect(yield* mcp.oauthIncident!(context.sessionId)).toBe("library")
        expect((yield* mcp.status()).library).toMatchObject({ status: "needs_auth", expired: true })
        expect((yield* mcp.readiness!()).servers.find((item) => item.name === "library")).toEqual({
          name: "library",
          status: "needs_auth",
        })
        yield* mcp.oauthIncident!(context.sessionId, "library")
        expect(yield* mcp.oauthIncident!(context.sessionId)).toBeUndefined()
        yield* MCP.releaseTurnClients(context)

        // Reconnect, trigger expiry on a new session, and verify removeAuth clears the incident.
        expect(yield* mcp.authenticate("library")).toEqual({ status: "connected", oauth: true })
        const second = { sessionId: "ses_remove", turnId: "turn_remove", actorId: "main" }
        const secondTools = yield* mcp.tools(second)
        yield* Effect.promise(async () => {
          await expect(
            Promise.resolve(secondTools.library_save.execute!({}, { toolCallId: "call_remove", messages: [] })),
          ).rejects.toThrow()
        })
        expect(yield* mcp.oauthIncident!(second.sessionId)).toBe("library")
        yield* mcp.removeAuth("library")
        expect(yield* mcp.oauthIncident!(second.sessionId)).toBeUndefined()
        yield* MCP.releaseTurnClients(second)
      }),
    )
  }),
)

it.live("interrupting authenticate releases the OAuth login slot and SSE 401 resolves to needs_auth", () =>
  Effect.gen(function* () {
    let stored: string | undefined
    let opened = Promise.withResolvers<void>()
    let autoComplete = false
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { origin, pathname } = new URL(request.url)
        if (pathname === "/.well-known/oauth-protected-resource/sse")
          return Response.json({ resource: origin + "/sse", authorization_servers: [origin] })
        if (pathname === "/.well-known/oauth-authorization-server")
          return Response.json({
            issuer: origin,
            authorization_endpoint: origin + "/auth",
            token_endpoint: origin + "/token",
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          })
        if (pathname === "/token") return Response.json({ access_token: "sse-access", token_type: "Bearer" })
        // StreamableHTTP POST gets 405 so connectRemote falls back to SSE GET, which returns 401.
        if (request.method === "POST") return new Response(null, { status: 405 })
        return new Response(null, { status: 401 })
      },
    })
    McpOAuth.configure({
      read: () => stored,
      write: async (value) => {
        stored = value
      },
      async open(url) {
        opened.resolve()
        if (!autoComplete) return
        const query = new URL(url).searchParams
        await fetch(query.get("redirect_uri") + "?code=ok&state=" + query.get("state"))
      },
    })
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await McpOAuth.reset()
        await server.stop(true)
      }),
    )
    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service
        yield* mcp.add("sseOnly", { type: "remote", url: server.url.origin + "/sse", oauth: { clientId: "example" } })
        expect((yield* mcp.status()).sseOnly?.status).toBe("needs_auth")
        const fiber = yield* Effect.forkChild(mcp.authenticate("sseOnly"))
        yield* Effect.promise(() => opened.promise)
        expect(McpOAuth.current().pending("sseOnly")).toBe("waiting")
        yield* Fiber.interrupt(fiber)
        expect(McpOAuth.current().pending("sseOnly")).toBeUndefined()
        expect(McpOAuthCallback.isRunning()).toBe(false)
        opened = Promise.withResolvers<void>()
        autoComplete = true
        // Slot is free for a follow-up login attempt (fails on reconnect since /sse still returns 401, not slot conflict).
        const next = yield* mcp.authenticate("sseOnly")
        expect(next.status).toBe("needs_auth")
      }),
    )
  }),
)

it.live("401 during tools/list resolves to needs_auth, stale clients are pruned/closed, add() retires replaced grants, and incident dismiss works without name", () =>
  Effect.gen(function* () {
    let stored: string | undefined
    let requireAuthOnToolsList = true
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
            authorization_endpoint: `${origin}/auth`,
            token_endpoint: `${origin}/token`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          })
        }
        if (pathname === "/token") {
          return Response.json({ access_token: "tools-token", token_type: "Bearer", expires_in: 3600 })
        }
        if (request.method !== "POST") return new Response(null, { status: 405 })
        const msg = (await request.json()) as { id?: number; method: string }
        if (msg.id == null) return new Response(null, { status: 202 })
        if (msg.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "tools-auth", version: "1" },
            },
          })
        }
        if (requireAuthOnToolsList && request.headers.get("authorization") !== "Bearer tools-token") {
          return new Response(null, { status: 401 })
        }
        if (msg.method === "tools/call") {
          return new Response(null, { status: 401 })
        }
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: [{ name: "query", inputSchema: { type: "object" } }] },
        })
      },
    })

    McpOAuth.configure({
      read: () => stored,
      write: async (value) => {
        stored = value
      },
      async open(url) {
        const query = new URL(url).searchParams
        await fetch(`${query.get("redirect_uri")}?code=ok&state=${query.get("state")}`)
      },
    })
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await McpOAuth.reset()
        await server.stop(true)
      }),
    )

    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service
        const cfg = { type: "remote" as const, url: `${server.url.origin}/mcp`, oauth: { clientId: "client-a" } }
        // initialize returns 200, tools/list returns 401 -> must resolve to needs_auth, not failed,
        // and 2-step startAuth() must also detect the tools/list 401 and return an authorizationUrl.
        yield* mcp.add("gated", cfg)
        expect((yield* mcp.status()).gated?.status).toBe("needs_auth")
        const gatedStart = yield* mcp.startAuth("gated")
        expect(gatedStart.authorizationUrl).toContain(`${server.url.origin}/auth`)
        yield* Effect.promise(() => MCP.cancelAuth("gated"))

        // Authenticate and verify serverTools + clients().
        expect(yield* mcp.authenticate("gated")).toEqual({ status: "connected", oauth: true })
        expect(yield* mcp.serverTools!("gated")).toEqual([{ name: "query", description: undefined }])
        const liveClient = (yield* mcp.clients()).gated
        expect(liveClient).toBeDefined()

        // Trigger expiry via tools/call 401 -> stale client is pruned/closed on clients(), and dismiss(true) clears incident.
        const ctx = { sessionId: "ses_dismiss_all", turnId: "t1", actorId: "main" }
        const toolMap = yield* mcp.tools(ctx)
        yield* Effect.promise(async () => {
          await expect(Promise.resolve(toolMap.gated_query.execute!({}, { toolCallId: "c1", messages: [] }))).rejects.toThrow()
        })
        expect(yield* mcp.oauthIncident!(ctx.sessionId)).toBe("gated")
        yield* mcp.oauthIncident!(ctx.sessionId, true)
        expect(yield* mcp.oauthIncident!(ctx.sessionId)).toBeUndefined()
        yield* MCP.releaseTurnClients(ctx)
        expect((yield* mcp.clients()).gated).toBeUndefined()
        expect(liveClient?.transport).toBeUndefined()

        // Re-authenticate, then overwrite via add() with a new clientId -> old grant is retired automatically.
        expect(yield* mcp.authenticate("gated")).toEqual({ status: "connected", oauth: true })
        expect(McpOAuth.current().authorized("gated", cfg)).toBe(true)
        yield* mcp.add("gated", { ...cfg, oauth: { clientId: "client-b" } })
        expect(McpOAuth.current().authorized("gated", cfg)).toBe(false)

        // removeAuth on a disabled server keeps status disabled rather than flipping to needs_auth.
        requireAuthOnToolsList = false
        yield* mcp.add("disabled-oauth", { ...cfg, enabled: false })
        yield* mcp.removeAuth("disabled-oauth")
        expect((yield* mcp.status())["disabled-oauth"]).toEqual({ status: "disabled" })
      }),
    )
  }),
)

it.live("startAuth falls back to SSE and completes via loopback callback, host-disabled supportsOAuth is false, refreshHost retires old grants, removeAuth clears prior-config grants, and superseded finishAuth does not persist", () =>
  Effect.gen(function* () {
    const { HostMcp } = yield* Effect.promise(() => import("../../src/mcp/host"))
    let stored: string | undefined
    let tokenGate: PromiseWithResolvers<void> | undefined
    let tokenEntered: PromiseWithResolvers<void> | undefined
    let failToken = false
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { origin, pathname } = new URL(request.url)
        if (pathname.startsWith("/.well-known/oauth-protected-resource/")) {
          const resourcePath = pathname.replace("/.well-known/oauth-protected-resource", "")
          return Response.json({ resource: `${origin}${resourcePath}`, authorization_servers: [origin] })
        }
        if (pathname === "/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: origin,
            authorization_endpoint: `${origin}/auth`,
            token_endpoint: `${origin}/token`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          })
        }
        if (pathname === "/token") {
          tokenEntered?.resolve()
          if (tokenGate) await tokenGate.promise
          if (failToken) return Response.json({ error: "invalid_grant" }, { status: 400 })
          return Response.json({ access_token: "sse-token", token_type: "Bearer", expires_in: 3600 })
        }
        if (pathname === "/sse") {
          if (request.method === "POST") return new Response(null, { status: 405 })
          if (request.headers.get("authorization") !== "Bearer sse-token") {
            return new Response(null, { status: 401 })
          }
          // Authenticated SSE endpoint returns 401 on subsequent connect if needed; here respond 200 SSE stream.
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("event: endpoint\ndata: /sse-msg\n\n"))
            },
          })
          return new Response(stream, { headers: { "content-type": "text/event-stream" } })
        }
        if (pathname === "/mcp") {
          if (request.headers.get("authorization") !== "Bearer sse-token") {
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
                  serverInfo: { name: "mcp", version: "1" },
                }
              : { tools: [{ name: "act", inputSchema: { type: "object" } }] }
          return Response.json({ jsonrpc: "2.0", id: msg.id, result })
        }
        return new Response(null, { status: 404 })
      },
    })

    McpOAuth.configure({
      read: () => stored,
      write: async (value) => {
        stored = value
      },
      async open(url) {
        const query = new URL(url).searchParams
        await fetch(`${query.get("redirect_uri")}?code=ok&state=${query.get("state")}`)
      },
    })
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        tokenGate?.resolve()
        HostMcp.set({})
        await McpOAuth.reset()
        await server.stop(true)
      }),
    )

    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service

        // 1. Host-owned disabled remote server reports supportsOAuth === false (avoids HTTP 500).
        HostMcp.set({
          hostDisabled: { type: "remote", url: `${server.url.origin}/mcp`, enabled: false },
        })
        expect(yield* mcp.supportsOAuth("hostDisabled")).toBe(false)

        // 2. Host-owned remote server changed via HostMcp.set() retires old grant in refreshHost().
        const hostCfgA = { type: "remote" as const, url: `${server.url.origin}/mcp`, oauth: { clientId: "host-a" } }
        HostMcp.set({ hostAuth: hostCfgA })
        expect(yield* mcp.authenticate("hostAuth")).toEqual({ status: "connected", oauth: true })
        expect(McpOAuth.current().authorized("hostAuth", hostCfgA)).toBe(true)
        HostMcp.set({ hostAuth: { ...hostCfgA, oauth: { clientId: "host-b" } } })
        yield* mcp.status()
        expect(McpOAuth.current().authorized("hostAuth", hostCfgA)).toBe(false)
        HostMcp.set({})

        // 3. startAuth() falls back to SSE (POST 405 -> GET 401), binds callback with active state,
        //    and hitting the loopback callback URL completes auth instead of returning 400.
        const sseCfg = { type: "remote" as const, url: `${server.url.origin}/sse`, oauth: { clientId: "sse-id" } }
        yield* mcp.add("sseStart", sseCfg)
        const started = yield* mcp.startAuth("sseStart")
        expect(started.authorizationUrl).toContain(`${server.url.origin}/auth`)
        const params = new URL(started.authorizationUrl).searchParams
        const cbRes = yield* Effect.promise(() =>
          fetch(`${params.get("redirect_uri")}?code=cb-ok&state=${params.get("state")}`),
        )
        expect(cbRes.status).toBe(200)
        // Wait briefly for the passive callback handler to finish exchanging & releasing the callback server.
        yield* Effect.promise(async () => {
          for (let i = 0; i < 50 && !McpOAuth.current().authorized("sseStart", sseCfg); i++) {
            await Bun.sleep(20)
          }
        })
        expect(McpOAuth.current().authorized("sseStart", sseCfg)).toBe(true)
        expect(McpOAuthCallback.isRunning()).toBe(false)

        // 4. Superseded finishAuth() must NOT write the obsolete grant to storage, and failed finishAuth() releases callback.
        const mcpCfg = { type: "remote" as const, url: `${server.url.origin}/mcp`, oauth: { clientId: "m1" } }
        yield* mcp.add("raceSrv", mcpCfg)
        yield* mcp.startAuth("raceSrv")
        tokenEntered = Promise.withResolvers<void>()
        tokenGate = Promise.withResolvers<void>()
        const finishing = yield* Effect.forkChild(mcp.finishAuth("raceSrv", "stale-code"))
        yield* Effect.promise(() => tokenEntered!.promise)
        // Supersede by calling removeAuth before token exchange finishes.
        yield* mcp.removeAuth("raceSrv")
        tokenGate.resolve()
        tokenGate = undefined
        tokenEntered = undefined
        const finishRes = yield* Fiber.join(finishing)
        expect(finishRes).toEqual({ status: "failed", error: "OAuth attempt superseded" })
        expect(McpOAuth.current().authorized("raceSrv", mcpCfg)).toBe(false)
        expect(McpOAuthCallback.isRunning()).toBe(false)

        // Failed finishAuth() cleans up pending attempt & releases callback port.
        yield* mcp.startAuth("raceSrv")
        failToken = true
        const failedFinish = yield* mcp.finishAuth("raceSrv", "bad-code")
        failToken = false
        expect(failedFinish).toEqual({ status: "failed", error: "OAuth completion failed" })
        expect(McpOAuthCallback.isRunning()).toBe(false)

        // 5. removeAuth() clears grants saved under a prior config key even after config URL/clientId changed.
        const oldCfg = { type: "remote" as const, url: `${server.url.origin}/mcp`, oauth: { clientId: "old-id" } }
        yield* mcp.add("editedSrv", oldCfg)
        expect(yield* mcp.authenticate("editedSrv")).toEqual({ status: "connected", oauth: true })
        expect(McpOAuth.current().authorized("editedSrv", oldCfg)).toBe(true)
        // Simulate external grant leftover under oldCfg while config now has new-id:
        const rawBefore = stored
        yield* mcp.add("editedSrv", { ...oldCfg, oauth: { clientId: "new-id" } })
        stored = rawBefore
        expect(McpOAuth.current().authorized("editedSrv", oldCfg)).toBe(true)
        yield* mcp.removeAuth("editedSrv")
        expect(McpOAuth.current().authorized("editedSrv", oldCfg)).toBe(false)
      }),
    )
  }),
)

it.live("onToolFailure still records session incident even if pruneStaleClients() removes s.clients[name] mid-failure", () =>
  Effect.gen(function* () {
    let stored: string | undefined
    let onClearGrant: (() => Promise<void>) | undefined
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
            authorization_endpoint: `${origin}/auth`,
            token_endpoint: `${origin}/token`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          })
        }
        if (pathname === "/token") {
          return Response.json({ access_token: "race-tok", token_type: "Bearer", expires_in: 3600 })
        }
        if (request.method !== "POST") return new Response(null, { status: 405 })
        const msg = (await request.json()) as { id?: number; method: string }
        if (msg.id == null) return new Response(null, { status: 202 })
        if (msg.method === "tools/call" || request.headers.get("authorization") !== "Bearer race-tok") {
          return new Response(null, { status: 401 })
        }
        const result =
          msg.method === "initialize"
            ? {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "race-incident", version: "1" },
              }
            : { tools: [{ name: "ping", inputSchema: { type: "object" } }] }
        return Response.json({ jsonrpc: "2.0", id: msg.id, result })
      },
    })

    McpOAuth.configure({
      read: () => stored,
      write: async (value) => {
        stored = value
        if (value === undefined && onClearGrant) {
          const hook = onClearGrant
          onClearGrant = undefined
          await hook()
        }
      },
      async open(url) {
        const query = new URL(url).searchParams
        await fetch(`${query.get("redirect_uri")}?code=ok&state=${query.get("state")}`)
      },
    })
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await McpOAuth.reset()
        await server.stop(true)
      }),
    )

    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service
        const bridge = yield* EffectBridge.make()
        const cfg = { type: "remote" as const, url: `${server.url.origin}/mcp`, oauth: { clientId: "race-c" } }
        yield* mcp.add("raced", cfg)
        expect(yield* mcp.authenticate("raced")).toEqual({ status: "connected", oauth: true })

        const ctx = { sessionId: "ses_pruned_race", turnId: "t_race", actorId: "main" }
        const tools = yield* mcp.tools(ctx)
        // Simulate concurrent GET /mcp polling pruning the expired client right as grant is cleared,
        // before tools/call unwinds into onToolFailure.
        onClearGrant = async () => {
          await bridge.promise(mcp.status())
        }
        yield* Effect.promise(async () => {
          await expect(
            Promise.resolve(tools.raced_ping.execute!({}, { toolCallId: "call_race", messages: [] })),
          ).rejects.toThrow()
        })
        expect((yield* mcp.clients()).raced).toBeUndefined()
        // Client was retired (not forcefully closed) while the active turn still retains it.
        expect(yield* mcp.oauthIncident!(ctx.sessionId)).toBe("raced")
        expect(yield* mcp.oauthIncidents!(ctx.sessionId)).toEqual(["raced"])
        yield* MCP.releaseTurnClients(ctx)
      }),
    )
  }),
)

it.live("startAuth then authenticate releases old lease, concurrent finishAuth exchanges once, and HostMcp takeover blocks write before persisting", () =>
  Effect.gen(function* () {
    const { HostMcp } = yield* Effect.promise(() => import("../../src/mcp/host"))
    let stored: string | undefined
    let writes = 0
    let tokenCalls = 0
    let tokenEntered: PromiseWithResolvers<void> | undefined
    let tokenGate: PromiseWithResolvers<void> | undefined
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
            authorization_endpoint: `${origin}/auth`,
            token_endpoint: `${origin}/token`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          })
        }
        if (pathname === "/token") {
          tokenCalls++
          tokenEntered?.resolve()
          if (tokenGate) await tokenGate.promise
          return Response.json({ access_token: "edge-token", token_type: "Bearer", expires_in: 3600 })
        }
        if (request.headers.get("authorization") !== "Bearer edge-token") {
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
                serverInfo: { name: "edge-mcp", version: "1" },
              }
            : { tools: [{ name: "go", inputSchema: { type: "object" } }] }
        return Response.json({ jsonrpc: "2.0", id: msg.id, result })
      },
    })

    McpOAuth.configure({
      read: () => stored,
      write: async (value) => {
        writes++
        stored = value
      },
      async open(url) {
        const query = new URL(url).searchParams
        await fetch(`${query.get("redirect_uri")}?code=ok&state=${query.get("state")}`)
      },
    })
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        tokenGate?.resolve()
        HostMcp.set({})
        await McpOAuth.reset()
        await server.stop(true)
      }),
    )

    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service
        const cfg = { type: "remote" as const, url: `${server.url.origin}/mcp`, oauth: { clientId: "edge-c" } }

        // 1. startAuth() wires to MCP.pendingAuth / reopenAuth / cancelAuth, and disabled user servers are rejected.
        yield* mcp.add("disabledUser", { ...cfg, enabled: false })
        expect(yield* mcp.supportsOAuth("disabledUser")).toBe(false)

        let reopenedUrl: string | undefined
        McpOAuth.configure({
          read: () => stored,
          write: async (value) => {
            writes++
            stored = value
          },
          async open(url) {
            reopenedUrl = url
            const query = new URL(url).searchParams
            await fetch(`${query.get("redirect_uri")}?code=ok&state=${query.get("state")}`)
          },
        })
        yield* mcp.add("twoStepCtrl", cfg)
        // Passive 401 probe from add() must NOT report as waiting or allow reopening without a bound callback.
        expect(MCP.pendingAuth("twoStepCtrl")).toBeUndefined()
        expect(yield* Effect.promise(() => MCP.reopenAuth("twoStepCtrl"))).toBe(false)
        expect(reopenedUrl).toBeUndefined()

        const ctrlStart = yield* mcp.startAuth("twoStepCtrl")
        expect(MCP.pendingAuth("twoStepCtrl")).toBe("waiting")
        expect(yield* Effect.promise(() => MCP.cancelAuth("twoStepCtrl").then(() => MCP.pendingAuth("twoStepCtrl")))).toBeUndefined()
        expect(McpOAuthCallback.isRunning()).toBe(false)
        expect(ctrlStart.authorizationUrl).toContain(`${server.url.origin}/auth`)
        expect(reopenedUrl).toBeUndefined()

        // 2. startAuth() abandoned in favor of authenticate() must not leak the callback lease or pendingAuths.
        yield* mcp.add("switchFlow", cfg)
        yield* mcp.startAuth("switchFlow")
        expect(McpOAuthCallback.isRunning()).toBe(true)
        expect(yield* mcp.authenticate("switchFlow")).toEqual({ status: "connected", oauth: true })
        expect(McpOAuthCallback.isRunning()).toBe(false)
        expect(McpOAuthCallback.hasPending()).toBe(false)

        // 3. Concurrent finishAuth() calls for the same attempt only exchange /token once,
        //    and while finishing, pendingAuth/reopenAuth report no active wait.
        yield* mcp.add("dupFinish", cfg)
        yield* mcp.startAuth("dupFinish")
        tokenCalls = 0
        tokenEntered = Promise.withResolvers<void>()
        tokenGate = Promise.withResolvers<void>()
        const first = yield* Effect.forkChild(mcp.finishAuth("dupFinish", "once-code"))
        yield* Effect.promise(() => tokenEntered!.promise)
        expect(MCP.pendingAuth("dupFinish")).toBeUndefined()
        expect(yield* Effect.promise(() => MCP.reopenAuth("dupFinish"))).toBe(false)
        const second = yield* mcp.finishAuth("dupFinish", "once-code")
        expect(second).toEqual({ status: "failed", error: "OAuth completion already in progress" })
        tokenGate.resolve()
        tokenGate = undefined
        tokenEntered = undefined
        expect(yield* Fiber.join(first)).toEqual({ status: "connected", oauth: true })
        expect(tokenCalls).toBe(1)
        expect(McpOAuthCallback.isRunning()).toBe(false)

        // 3. User-owned finishAuth() preempted by HostMcp.set() mid-exchange must NOT write to storage.
        yield* mcp.add("preempted", cfg)
        yield* mcp.startAuth("preempted")
        writes = 0
        tokenEntered = Promise.withResolvers<void>()
        tokenGate = Promise.withResolvers<void>()
        const userFinish = yield* Effect.forkChild(mcp.finishAuth("preempted", "preempt-code"))
        yield* Effect.promise(() => tokenEntered!.promise)
        HostMcp.set({ preempted: { type: "remote", url: `${server.url.origin}/mcp`, oauth: false } })
        tokenGate.resolve()
        tokenGate = undefined
        tokenEntered = undefined
        expect(yield* Fiber.join(userFinish)).toEqual({ status: "failed", error: "OAuth attempt superseded" })
        expect(writes).toBe(0)
        expect(McpOAuthCallback.isRunning()).toBe(false)
      }),
    )
  }),
)

it.live("interrupting startAuth mid-DCR releases callback lease, and disabling a server cancels 2-step pending auth and blocks authenticate/finishAuth persistence", () =>
  Effect.gen(function* () {
    let stored: string | undefined
    let dcrEntered: PromiseWithResolvers<void> | undefined
    let dcrGate: PromiseWithResolvers<void> | undefined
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
            authorization_endpoint: `${origin}/auth`,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          })
        }
        if (pathname === "/register") {
          dcrEntered?.resolve()
          if (dcrGate) await dcrGate.promise
          return Response.json({
            client_id: "dcr-interrupted",
            redirect_uris: ["http://127.0.0.1:19876/mcp/oauth/callback"],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          })
        }
        if (pathname === "/token") {
          return Response.json({ access_token: "dis-token", token_type: "Bearer", expires_in: 3600 })
        }
        return new Response(null, { status: 401 })
      },
    })

    let loginGate: PromiseWithResolvers<void> | undefined
    let loginOpened: PromiseWithResolvers<string> | undefined
    McpOAuth.configure({
      read: () => stored,
      write: async (value) => {
        stored = value
      },
      async open(url) {
        loginOpened?.resolve(url)
        if (loginGate) await loginGate.promise
        const query = new URL(url).searchParams
        await fetch(`${query.get("redirect_uri")}?code=ok&state=${query.get("state")}`)
      },
    })
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        dcrGate?.resolve()
        loginGate?.resolve()
        await McpOAuth.reset()
        await server.stop(true)
      }),
    )

    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service

        // 1. Interrupting startAuth() during DCR after callback acquire must release the lease & stop server.
        const dcrCfg = { type: "remote" as const, url: `${server.url.origin}/mcp` }
        yield* mcp.add("dcrAbort", dcrCfg)
        dcrEntered = Promise.withResolvers<void>()
        dcrGate = Promise.withResolvers<void>()
        const startFiber = yield* Effect.forkChild(mcp.startAuth("dcrAbort", "dcr"))
        yield* Effect.promise(() => dcrEntered!.promise)
        expect(McpOAuthCallback.isRunning()).toBe(true)
        yield* Fiber.interrupt(startFiber)
        dcrGate.resolve()
        dcrGate = undefined
        dcrEntered = undefined
        expect(McpOAuthCallback.isRunning()).toBe(false)
        expect(McpOAuthCallback.hasPending()).toBe(false)
        // Subsequent login on a different custom callback endpoint succeeds (no "busy on another endpoint").
        const customCfg = {
          type: "remote" as const,
          url: `${server.url.origin}/mcp`,
          oauth: { clientId: "c1", redirectUri: "http://127.0.0.1:18123/alt/callback" },
        }
        yield* mcp.add("altPort", customCfg)
        const altStart = yield* mcp.startAuth("altPort")
        expect(altStart.authorizationUrl).toContain("18123")
        yield* Effect.promise(() => MCP.cancelAuth("altPort"))
        expect(McpOAuthCallback.isRunning()).toBe(false)

        // 2. Disabling via add({ enabled: false }) clears 2-step pendingAuth/reopenAuth and releases callback lease.
        const fixedCfg = { type: "remote" as const, url: `${server.url.origin}/mcp`, oauth: { clientId: "fixed-1" } }
        yield* mcp.add("disable2step", fixedCfg)
        yield* mcp.startAuth("disable2step")
        expect(MCP.pendingAuth("disable2step")).toBe("waiting")
        expect(McpOAuthCallback.isRunning()).toBe(true)
        yield* mcp.add("disable2step", { ...fixedCfg, enabled: false })
        expect(MCP.pendingAuth("disable2step")).toBeUndefined()
        expect(yield* Effect.promise(() => MCP.reopenAuth("disable2step"))).toBe(false)
        expect(McpOAuthCallback.isRunning()).toBe(false)

        // 3. Disabling during authenticate() rejects the completed login and forgets any stored grant.
        yield* mcp.add("disable1step", fixedCfg)
        loginOpened = Promise.withResolvers<string>()
        loginGate = Promise.withResolvers<void>()
        const authFiber = yield* Effect.forkChild(mcp.authenticate("disable1step"))
        yield* Effect.promise(() => loginOpened!.promise)
        yield* mcp.add("disable1step", { ...fixedCfg, enabled: false })
        loginGate.resolve()
        loginGate = undefined
        loginOpened = undefined
        const authRes = yield* Fiber.join(authFiber)
        expect(authRes.status).toBe("failed")
        expect(McpOAuth.current().authorized("disable1step", fixedCfg)).toBe(false)
        expect(McpOAuthCallback.isRunning()).toBe(false)

        // 4. Stale user authenticate() failing with needs_client_registration after HostMcp takes over
        //    mid-discovery must not overwrite the new HostMcp generation's connected status.
        const { HostMcp } = yield* Effect.promise(() => import("../../src/mcp/host"))
        let metaEntered: PromiseWithResolvers<void> | undefined
        let metaGate: PromiseWithResolvers<void> | undefined
        const noRegServer = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              async fetch(req) {
                const { origin, pathname } = new URL(req.url)
                if (pathname === "/.well-known/oauth-protected-resource/old") {
                  return Response.json({ resource: `${origin}/old`, authorization_servers: [origin] })
                }
                if (pathname === "/.well-known/oauth-authorization-server") {
                  metaEntered?.resolve()
                  if (metaGate) await metaGate.promise
                  return Response.json({
                    issuer: origin,
                    authorization_endpoint: `${origin}/auth`,
                    token_endpoint: `${origin}/token`,
                    response_types_supported: ["code"],
                    code_challenge_methods_supported: ["S256"],
                  })
                }
                if (pathname === "/old") return new Response(null, { status: 401 })
                if (pathname === "/new" && req.method === "POST") {
                  const msg = (await req.json()) as { id?: number; method: string }
                  if (msg.id == null) return new Response(null, { status: 202 })
                  const result =
                    msg.method === "initialize"
                      ? {
                          protocolVersion: "2025-03-26",
                          capabilities: { tools: {} },
                          serverInfo: { name: "new-host", version: "1" },
                        }
                      : { tools: [{ name: "ready", inputSchema: { type: "object" } }] }
                  return Response.json({ jsonrpc: "2.0", id: msg.id, result })
                }
                return new Response(null, { status: 404 })
              },
            }),
          ),
          (srv) => Effect.promise(() => srv.stop(true)),
        )
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            metaGate?.resolve()
            HostMcp.set({})
          }),
        )

        yield* mcp.add("hostGen", { type: "remote", url: `${noRegServer.url.origin}/old`, enabled: true })
        metaEntered = Promise.withResolvers<void>()
        metaGate = Promise.withResolvers<void>()
        const staleAuth = yield* Effect.forkChild(mcp.authenticate("hostGen"))
        yield* Effect.promise(() => metaEntered!.promise)
        // Host takes over the same name with a healthy server before the stale authenticate() finishes discovery.
        HostMcp.set({ hostGen: { type: "remote", url: `${noRegServer.url.origin}/new`, oauth: false, enabled: true } })
        expect((yield* mcp.status()).hostGen?.status).toBe("connected")
        metaGate.resolve()
        metaGate = undefined
        metaEntered = undefined
        expect((yield* Fiber.join(staleAuth)).status).toBe("needs_client_registration")
        expect((yield* mcp.status()).hostGen?.status).toBe("connected")
      }),
    )
  }),
)

it.live("interrupting finishAuth mid-exchange aborts the token request and prevents persisting a grant", () =>
  Effect.gen(function* () {
    let stored: string | undefined
    let tokenEntered: PromiseWithResolvers<void> | undefined
    let tokenAborted: PromiseWithResolvers<boolean> | undefined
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
            authorization_endpoint: `${origin}/auth`,
            token_endpoint: `${origin}/token`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          })
        }
        if (pathname === "/token") {
          tokenEntered?.resolve()
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              tokenAborted?.resolve(false)
              resolve()
            }, 5000)
            request.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer)
                tokenAborted?.resolve(true)
                resolve()
              },
              { once: true },
            )
          })
          return Response.json({ access_token: "late-token", token_type: "Bearer", expires_in: 3600 })
        }
        return new Response(null, { status: 401 })
      },
    })

    McpOAuth.configure({
      read: () => stored,
      write: async (value) => {
        stored = value
      },
      async open() {},
    })
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await McpOAuth.reset()
        await server.stop(true)
      }),
    )

    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service
        const cfg = { type: "remote" as const, url: `${server.url.origin}/mcp`, oauth: { clientId: "abort-c" } }
        yield* mcp.add("abortFinish", cfg)
        yield* mcp.startAuth("abortFinish")
        tokenEntered = Promise.withResolvers<void>()
        tokenAborted = Promise.withResolvers<boolean>()
        const fiber = yield* Effect.forkChild(mcp.finishAuth("abortFinish", "code-abort"))
        yield* Effect.promise(() => tokenEntered!.promise)
        yield* Fiber.interrupt(fiber)
        expect(yield* Effect.promise(() => tokenAborted!.promise)).toBe(true)
        expect(stored).toBeUndefined()
        expect(McpOAuthCallback.isRunning()).toBe(false)
      }),
    )
  }),
)
