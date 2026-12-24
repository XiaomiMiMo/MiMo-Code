import { expect, test } from "bun:test"
import { RemoteOAuth, enabled, registration, dynamicRegistration, type OAuthHost } from "../../src/mcp/remote-oauth"
import { McpOAuthCallback } from "../../src/mcp/oauth-callback"
import { createHash } from "node:crypto"

test("registration selects only advertised strategies, explicit choices never fall back", () => {
  const options = { clientId: "own", cimd: "https://example.org/client.json", supportsCimd: true, dcr: true }
  expect(registration("auto", options)).toBe("own")
  expect(registration("auto", { ...options, clientId: undefined })).toBe(options.cimd)
  expect(registration("auto", { ...options, clientId: undefined, cimd: undefined })).toBe(dynamicRegistration)
  expect(registration("cimd", { ...options, supportsCimd: false })).toBeUndefined()
  expect(registration("dcr", { ...options, dcr: false })).toBeUndefined()
  expect(registration("auto", { supportsCimd: true, dcr: false })).toBeUndefined()
})

test("loopback PKCE, rotation, concurrent refresh, revocation and stale callback", async () => {
  let challenge = ""
  let refresh = 0
  let calls = 0
  let stored: string | undefined
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === "/.well-known/oauth-protected-resource/mcp")
        return Response.json({
          resource: u.origin + "/mcp",
          authorization_servers: [u.origin],
          scopes_supported: ["mcp"],
        })
      if (u.pathname === "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer: u.origin,
          authorization_endpoint: u.origin + "/auth",
          token_endpoint: u.origin + "/token",
          client_id_metadata_document_supported: true,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        })
      if (u.pathname === "/token") {
        const data = new URLSearchParams(await req.text())
        if (data.get("grant_type") === "refresh_token") {
          refresh++
          if (refresh > 1) return Response.json({ error: "invalid_grant" }, { status: 400 })
          expect(data.get("refresh_token")).toBe("first")
          return Response.json({
            access_token: "valid",
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: "second",
          })
        }
        expect(createHash("sha256").update(data.get("code_verifier")!).digest("base64url")).toBe(challenge)
        return Response.json({ access_token: "short", refresh_token: "first", expires_in: 1, token_type: "Bearer" })
      }
      calls++
      return new Response(null, {
        status: req.headers.get("authorization") === "Bearer valid" && calls < 3 ? 200 : 401,
      })
    },
  })
  const config = { type: "remote" as const, url: server.url.origin + "/mcp" }
  let callback = ""
  const host: OAuthHost = {
    clientMetadataUrl: "https://example.org/client.json",
    read: () => stored,
    write: async (value) => {
      stored = value
    },
    async open(link) {
      const params = new URL(link).searchParams
      expect(params.get("client_id")).toBe("https://example.org/client.json")
      expect(params.get("code_challenge_method")).toBe("S256")
      expect(params.get("scope")).toBe("mcp")
      challenge = params.get("code_challenge")!
      callback = params.get("redirect_uri") + "?code=test&state=" + params.get("state")
      await fetch(callback)
    },
  }
  try {
    const manager = new RemoteOAuth(host)
    await manager.login("example", config, "auto")
    expect(stored).toContain("first")
    const restarted = new RemoteOAuth(host)
    const resource = restarted.transport("example", config)
    expect((await Promise.all([resource(config.url), resource(config.url)])).map((r) => r.status)).toEqual([200, 200])
    expect(refresh).toBe(1)
    expect(stored).toContain("second")
    await expect(
      resource(config.url, { method: "POST", body: JSON.stringify({ method: "tools/call" }) }),
    ).rejects.toThrow()
    expect(calls).toBe(3)
    expect(restarted.expired("example", config)).toBe(true)
    expect(stored ?? "").not.toContain("second")
    expect(McpOAuthCallback.isRunning()).toBe(false)
    await restarted.login("example", config, "auto")
    const oldTransport = restarted.transport("example", config)
    await restarted.configurationChanged("example", config, { ...config, url: server.url.origin + "/other" })
    expect(restarted.authorized("example", config)).toBe(false)
    const staleCallback = callback
    let verifiedStale = false
    const defaultOpen = (link: string) => {
      const params = new URL(link).searchParams
      expect(params.get("client_id")).toBe("https://example.org/client.json")
      expect(params.get("code_challenge_method")).toBe("S256")
      expect(params.get("scope")).toBe("mcp")
      challenge = params.get("code_challenge")!
      callback = params.get("redirect_uri") + "?code=test&state=" + params.get("state")
      return fetch(callback)
    }
    host.open = async (link) => {
      if (!verifiedStale) {
        verifiedStale = true
        expect((await fetch(staleCallback)).status).toBe(400)
      }
      await defaultOpen(link)
    }
    await restarted.login("example", config, "auto")
    expect(verifiedStale).toBe(true)
    await expect(oldTransport(config.url)).rejects.toThrow()
    expect(calls).toBe(3)
    await restarted.forget("example", config)
    host.open = async () => {
      restarted.cancel("example")
    }
    await expect(restarted.login("example", config, "auto")).rejects.toThrow()
    expect(restarted.authorized("example", config)).toBe(false)
  } finally {
    await McpOAuthCallback.stop()
    await server.stop(true)
  }
})

test("unauthenticated redirects, notifications/initialized retry, PRM outage resilience, close rollback, cancel+retry and reopen failure", async () => {
  let prmOutage = false
  let refreshError: string | undefined
  let tokenCount = 0
  let initializedCalls = 0
  let stored: string | undefined
  let writeGate: PromiseWithResolvers<void> | undefined
  let writeStarted: PromiseWithResolvers<void> | undefined

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === "/public") return Response.redirect(u.origin + "/public/", 302)
      if (u.pathname === "/public/") return new Response("ok", { status: 200 })
      if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
        if (prmOutage) return new Response(null, { status: 503 })
        return Response.json({
          resource: u.origin + "/mcp",
          authorization_servers: [u.origin],
          scopes_supported: ["mcp"],
        })
      }
      if (u.pathname === "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer: u.origin,
          authorization_endpoint: u.origin + "/auth",
          token_endpoint: u.origin + "/token",
          client_id_metadata_document_supported: true,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        })
      if (u.pathname === "/token") {
        const data = new URLSearchParams(await req.text())
        if (data.get("grant_type") === "refresh_token") {
          if (refreshError) return Response.json({ error: refreshError }, { status: 400 })
          tokenCount++
          return Response.json({
            access_token: "fresh-" + tokenCount,
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: "refresh-" + tokenCount,
          })
        }
        tokenCount++
        return Response.json({
          access_token: "initial-" + tokenCount,
          refresh_token: "refresh-" + tokenCount,
          expires_in: 3600,
          token_type: "Bearer",
        })
      }
      if (u.pathname === "/mcp") {
        const body = await req.text()
        let method: string | undefined
        try {
          method = JSON.parse(body).method
        } catch {}
        if (method === "notifications/initialized") {
          initializedCalls++
          if (req.headers.get("authorization") === "Bearer initial-1") return new Response(null, { status: 401 })
          return new Response(null, { status: 202 })
        }
        return new Response(null, { status: 401 })
      }
      return new Response(null, { status: 404 })
    },
  })

  const config = { type: "remote" as const, url: server.url.origin + "/mcp" }
  const publicConfig = { type: "remote" as const, url: server.url.origin + "/public" }
  let openFn = async (link: string) => {
    const params = new URL(link).searchParams
    await fetch(params.get("redirect_uri") + "?code=ok&state=" + params.get("state"))
  }
  const host: OAuthHost = {
    clientMetadataUrl: "https://example.org/client.json",
    read: () => stored,
    write: async (value) => {
      writeStarted?.resolve()
      if (writeGate) await writeGate.promise
      stored = value
    },
    open: (link) => openFn(link),
  }

  try {
    // Corrupt vault JSON does not crash state readers.
    stored = "{not-json"
    const manager = new RemoteOAuth(host)
    expect(manager.authorized("example", config)).toBe(false)
    expect(manager.generation("example", config)).toBeUndefined()
    stored = undefined

    // Unauthenticated non-OAuth remote transport follows HTTP redirects.
    const publicRes = await manager.transport("public", publicConfig)(publicConfig.url)
    expect(publicRes.status).toBe(200)
    expect(await publicRes.text()).toBe("ok")

    // 401 on notifications/initialized refreshes and retries; non-JSON POST does not throw SyntaxError or replay.
    await manager.login("example", config, "auto")
    const transport = manager.transport("example", config)
    const initRes = await transport(config.url, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    })
    expect(initRes.status).toBe(202)
    expect(initializedCalls).toBe(2)

    await expect(transport(config.url, { method: "POST", body: "not-json" })).rejects.toThrow(
      "OAuth refreshed. Retry the tool explicitly.",
    )

    // Transient PRM outage during refresh preserves the grant instead of marking it expired.
    prmOutage = true
    await expect(transport(config.url, { method: "GET" })).rejects.toThrow("OAuth refresh unavailable")
    expect(manager.authorized("example", config)).toBe(true)
    expect(manager.expired("example", config)).toBe(false)
    prmOutage = false

    // invalid_token during refresh clears the grant and marks it expired.
    refreshError = "invalid_token"
    await expect(transport(config.url, { method: "GET" })).rejects.toThrow("OAuth authentication required")
    expect(manager.authorized("example", config)).toBe(false)
    expect(manager.expired("example", config)).toBe(true)
    refreshError = undefined

    // reopen returns false on OS open error, and immediate cancel + retry succeeds without port conflict.
    let releaseSecond = false
    openFn = async (link) => {
      if (!releaseSecond) {
        releaseSecond = true
        openFn = async () => {
          throw new Error("OS refused browser")
        }
        expect(await manager.reopen("example")).toBe(false)
        manager.cancel("example")
        return
      }
      const params = new URL(link).searchParams
      await fetch(params.get("redirect_uri") + "?code=ok&state=" + params.get("state"))
    }
    const cancelledLogin = manager.login("example", config, "auto").catch(() => "cancelled")
    expect(await cancelledLogin).toBe("cancelled")
    openFn = async (link) => {
      const params = new URL(link).searchParams
      await fetch(params.get("redirect_uri") + "?code=ok&state=" + params.get("state"))
    }
    await manager.login("example", config, "auto")
    expect(manager.authorized("example", config)).toBe(true)

    // close() while host.write() is in flight rolls back the cancelled grant even after stopped=true.
    await manager.forget("example", config)
    writeStarted = Promise.withResolvers<void>()
    writeGate = Promise.withResolvers<void>()
    const closingLogin = manager.login("example", config, "auto").catch(() => "aborted")
    await writeStarted.promise
    const closing = manager.close()
    writeGate.resolve()
    writeGate = undefined
    writeStarted = undefined
    await closing
    expect(await closingLogin).toBe("aborted")
    expect(stored).toBeUndefined()
  } finally {
    await McpOAuthCallback.stop()
    await server.stop(true)
  }
})

test("supports per-server concurrent logins, fallback port when 19876 is busy, and custom clientName", async () => {
  const { createServer } = await import("node:net")
  const blocker = createServer()
  await new Promise<void>((resolve, reject) => {
    blocker.once("error", reject)
    blocker.listen(19876, "127.0.0.1", () => resolve())
  })

  const registeredNames: string[] = []
  const registeredRedirects: string[] = []
  let stored: string | undefined
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url)
      if (u.pathname.startsWith("/.well-known/oauth-protected-resource/")) {
        const resourcePath = u.pathname.replace("/.well-known/oauth-protected-resource", "")
        return Response.json({ resource: u.origin + resourcePath, authorization_servers: [u.origin] })
      }
      if (u.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: u.origin,
          authorization_endpoint: u.origin + "/auth",
          token_endpoint: u.origin + "/token",
          registration_endpoint: u.origin + "/register",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        })
      }
      if (u.pathname === "/register") {
        const body = (await req.json()) as { client_name: string; redirect_uris: string[] }
        registeredNames.push(body.client_name)
        registeredRedirects.push(body.redirect_uris[0] ?? "")
        return Response.json({
          client_id: "dcr-" + registeredNames.length,
          redirect_uris: body.redirect_uris,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        })
      }
      if (u.pathname === "/token") {
        const data = new URLSearchParams(await req.text())
        return Response.json({
          access_token: "tok-" + data.get("code"),
          token_type: "Bearer",
          expires_in: 3600,
        })
      }
      return new Response(null, { status: 404 })
    },
  })

  const pendingUrls: string[] = []
  const bothOpened = Promise.withResolvers<void>()
  const manager = new RemoteOAuth({
    clientName: "Custom Embedder",
    read: () => stored,
    write: async (value) => {
      stored = value
    },
    async open(link) {
      pendingUrls.push(link)
      if (pendingUrls.length === 2) bothOpened.resolve()
    },
  })

  try {
    const cfgA = { type: "remote" as const, url: server.url.origin + "/a" }
    const cfgB = { type: "remote" as const, url: server.url.origin + "/b" }

    const loginA = manager.login("alpha", cfgA, "dcr")
    const loginB = manager.login("beta", cfgB, "dcr")
    await bothOpened.promise

    // Same server cannot start a duplicate concurrent login.
    await expect(manager.login("alpha", cfgA, "dcr")).rejects.toThrow("OAuth login is unavailable")

    // Both logins share the ephemeral fallback port and advertised the custom clientName.
    expect(registeredNames).toEqual(["Custom Embedder", "Custom Embedder"])
    expect(registeredRedirects[0]).toBe(registeredRedirects[1])
    expect(new URL(registeredRedirects[0]!).port).not.toBe("19876")

    for (let i = 0; i < pendingUrls.length; i++) {
      const params = new URL(pendingUrls[i]!).searchParams
      const res = await fetch(`${params.get("redirect_uri")}?code=code-${i}&state=${params.get("state")}`)
      expect(res.status).toBe(200)
    }

    await Promise.all([loginA, loginB])
    expect(manager.authorized("alpha", cfgA)).toBe(true)
    expect(manager.authorized("beta", cfgB)).toBe(true)
    expect(manager.listStored().map((item) => item.name).sort()).toEqual(["alpha", "beta"])
    expect(McpOAuthCallback.isRunning()).toBe(false)
  } finally {
    await manager.close()
    await server.stop(true)
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
  }
})

test("CIMD and pre-registered clients refuse random-port fallback when 19876 is busy, enabled() tolerates malformed headers, and same-origin redirects + trailing-slash issuers work", async () => {
  // enabled() never throws synchronously on malformed header values.
  expect(
    enabled({
      type: "remote",
      url: "https://example.org/mcp",
      headers: { "Bad Header": "value\r\ninjected" },
    }),
  ).toBe(true)
  expect(
    enabled({
      type: "remote",
      url: "https://example.org/mcp",
      headers: { AUTHORIZATION: "Bearer static" },
    }),
  ).toBe(false)

  let stored: string | undefined
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          resource: `${u.origin}/mcp`,
          authorization_servers: [`${u.origin}/realms/demo`],
        })
      }
      if (u.pathname === "/.well-known/oauth-authorization-server/realms/demo") {
        return Response.json({
          // Trailing slash differs from PRM's `/realms/demo` and must still validate.
          issuer: `${u.origin}/realms/demo/`,
          authorization_endpoint: `${u.origin}/realms/demo/auth`,
          token_endpoint: `${u.origin}/realms/demo/token`,
          client_id_metadata_document_supported: true,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        })
      }
      if (u.pathname === "/realms/demo/token") {
        return Response.json({ access_token: "redir-token", token_type: "Bearer", expires_in: 3600 })
      }
      if (u.pathname === "/mcp") {
        return Response.redirect(`${u.origin}/mcp/`, 307)
      }
      if (u.pathname === "/mcp/") {
        if (req.headers.get("authorization") === "Bearer redir-token") {
          return new Response("same-origin-ok", { status: 200 })
        }
        return new Response(null, { status: 401 })
      }
      if (u.pathname === "/cross") {
        return Response.redirect("https://evil.example.org/steal", 307)
      }
      return new Response(null, { status: 404 })
    },
  })

  const { createServer } = await import("node:net")
  const blocker = createServer()
  await new Promise<void>((resolve, reject) => {
    blocker.once("error", reject)
    blocker.listen(19876, "127.0.0.1", () => resolve())
  })

  const manager = new RemoteOAuth({
    clientMetadataUrl: "https://example.org/client.json",
    read: () => stored,
    write: async (value) => {
      stored = value
    },
    async open(link) {
      const params = new URL(link).searchParams
      await fetch(`${params.get("redirect_uri")}?code=ok&state=${params.get("state")}`)
    },
  })

  const cimdCfg = { type: "remote" as const, url: `${server.url.origin}/mcp` }
  const preRegCfg = { type: "remote" as const, url: `${server.url.origin}/mcp`, oauth: { clientId: "fixed-id" } }

  try {
    // While 19876 is occupied, CIMD and pre-registered clients must NOT switch to an ephemeral port.
    await expect(manager.login("cimd-busy", cimdCfg, "cimd")).rejects.toThrow("OAuth callback port is in use")
    await expect(manager.login("prereg-busy", preRegCfg, "auto")).rejects.toThrow("OAuth callback port is in use")

    // Release 19876; now path-based issuer with trailing slash + same-origin 307 redirect succeed.
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
    await manager.login("cimd-ok", cimdCfg, "cimd")
    const transport = manager.transport("cimd-ok", cimdCfg)
    const okRes = await transport(cimdCfg.url, { method: "POST", body: "{}" })
    expect(okRes.status).toBe(200)
    expect(await okRes.text()).toBe("same-origin-ok")

    // Cross-origin redirects remain strictly rejected when authenticated.
    await expect(transport(`${server.url.origin}/cross`, { method: "POST", body: "{}" })).rejects.toThrow(
      "Invalid MCP origin",
    )
  } finally {
    await manager.close()
    await server.stop(true)
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
  }
})

test("DCR failure rolls back acquired callback lease and discoverMetadata honors WWW-Authenticate", async () => {
  let stored: string | undefined
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === "/custom-prm.json") {
        return Response.json({
          resource: `${u.origin}/mcp`,
          authorization_servers: [u.origin],
          scopes_supported: ["from-prm"],
        })
      }
      if (u.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: u.origin,
          authorization_endpoint: `${u.origin}/auth`,
          token_endpoint: `${u.origin}/token`,
          registration_endpoint: `${u.origin}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        })
      }
      if (u.pathname === "/register") {
        return new Response("registration failed", { status: 500 })
      }
      return new Response(null, { status: 404 })
    },
  })

  const manager = new RemoteOAuth({
    read: () => stored,
    write: async (value) => {
      stored = value
    },
    async open() {},
  })
  const cfg = { type: "remote" as const, url: `${server.url.origin}/mcp` }

  try {
    // discoverMetadata uses non-default resource_metadata + scope from WWW-Authenticate,
    // and rejects cross-origin resource_metadata URLs.
    const meta = await manager.discoverMetadata("debug-srv", cfg, {
      wwwAuthenticate: `Bearer resource_metadata="${server.url.origin}/custom-prm.json", scope="custom:read"`,
    })
    expect(meta.resource).toBe(`${server.url.origin}/mcp`)
    expect(meta.scope).toBe("custom:read")
    expect(meta.supportsDcr).toBe(true)

    await expect(
      manager.discoverMetadata("debug-srv", cfg, {
        wwwAuthenticate: `Bearer resource_metadata="https://evil.example.org/.well-known/oauth-protected-resource"`,
      }),
    ).rejects.toThrow("Invalid OAuth resource metadata origin")

    // DCR failure after callback lease acquisition must release and stop the callback server.
    await expect(manager.login("dcr-fail", cfg, "dcr")).rejects.toThrow()
    expect(McpOAuthCallback.isRunning()).toBe(false)
  } finally {
    await manager.close()
    await server.stop(true)
  }
})

test("reads legacy mcp-auth.json entries in-place, migrates on refresh while preserving sibling entries, and defaults store file to mcp-auth.json", async () => {
  const { existsSync, readFileSync, rmSync } = await import("node:fs")
  const path = await import("node:path")
  const { Global } = await import("../../src/global")

  let refreshed = 0
  let expireLegacy = false
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({ resource: `${u.origin}/mcp`, authorization_servers: [u.origin] })
      }
      if (u.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: u.origin,
          authorization_endpoint: `${u.origin}/auth`,
          token_endpoint: `${u.origin}/token`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        })
      }
      if (u.pathname === "/token") {
        const data = new URLSearchParams(await req.text())
        if (data.get("grant_type") === "refresh_token") {
          refreshed++
          expect(data.get("client_id")).toBe("legacy-cid")
          expect(data.get("refresh_token")).toBe("legacy-refresh")
          return Response.json({
            access_token: "migrated-access",
            refresh_token: "migrated-refresh",
            token_type: "Bearer",
            expires_in: 3600,
          })
        }
        return Response.json({ access_token: "new-access", token_type: "Bearer", expires_in: 3600 })
      }
      if (u.pathname === "/mcp") {
        const auth = req.headers.get("authorization")
        if (!expireLegacy && auth === "Bearer legacy-access") return new Response("legacy-ok", { status: 200 })
        if (auth === "Bearer migrated-access") return new Response("migrated-ok", { status: 200 })
        return new Response(null, { status: 401 })
      }
      return new Response(null, { status: 404 })
    },
  })

  const cfg = { type: "remote" as const, url: `${server.url.origin}/mcp` }
  const legacyFile = path.join(Global.Path.data, "mcp-auth.json")
  const initialLegacy = {
    notion: {
      serverUrl: cfg.url,
      tokens: {
        accessToken: "legacy-access",
        refreshToken: "legacy-refresh",
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        scope: "read",
      },
      clientInfo: {
        clientId: "legacy-cid",
        clientSecret: "legacy-secret",
      },
    },
    sibling: {
      serverUrl: "https://sibling.example.org/mcp",
      tokens: {
        accessToken: "sibling-access",
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      },
      clientInfo: { clientId: "sibling-cid" },
    },
    noClient: {
      serverUrl: cfg.url,
      tokens: {
        accessToken: "noclient-access",
        refreshToken: "noclient-refresh",
        expiresAt: Math.floor(Date.now() / 1000) - 60,
      },
    },
  }

  try {
    await Bun.write(legacyFile, JSON.stringify(initialLegacy, null, 2))
    const manager = new RemoteOAuth()

    // 1. Reads legacy entries directly from mcp-auth.json without re-login.
    expect(manager.authorized("notion", cfg)).toBe(true)
    expect(manager.authStatus("notion", cfg)).toBe("authenticated")
    expect(manager.grantInfo("notion", cfg)).toMatchObject({
      name: "notion",
      url: cfg.url,
      clientId: "legacy-cid",
      hasTokens: true,
      hasRefreshToken: true,
    })
    expect(manager.listStored().map((x) => x.name).sort()).toEqual(["noClient", "notion", "sibling"])

    // URL or explicit clientId mismatch never reuses the legacy entry.
    expect(manager.authorized("notion", { type: "remote", url: `${server.url.origin}/other` })).toBe(false)
    expect(manager.authorized("notion", { ...cfg, oauth: { clientId: "different-cid" } })).toBe(false)

    // 2. Active transport uses the legacy Bearer token seamlessly.
    const transport = manager.transport("notion", cfg)
    const r1 = await transport(cfg.url, { method: "GET" })
    expect(r1.status).toBe(200)
    expect(await r1.text()).toBe("legacy-ok")

    // 3. Verify zero race window during async writeStore() on legacy migration:
    //    isGenerationCurrent(legacyGen) must already be true the instant writeStore updates storage.
    let raceStored: string | undefined = JSON.stringify({
      raceLegacy: initialLegacy.notion,
    })
    let observedCurrentDuringWrite = false
    let observedNewGenDuringWrite = ""
    const raceMgr = new RemoteOAuth({
      read: () => raceStored,
      async write(val) {
        raceStored = val
        const currentGen = raceMgr.generation("raceLegacy", cfg)
        if (currentGen && !currentGen.startsWith("legacy:")) {
          observedNewGenDuringWrite = currentGen
          observedCurrentDuringWrite = raceMgr.isGenerationCurrent("raceLegacy", cfg, legacyGenBefore)
        }
      },
    })
    const legacyGenBefore = raceMgr.generation("raceLegacy", cfg)!
    expect(legacyGenBefore).toMatch(/^legacy:/)
    expireLegacy = true
    const raceTransport = raceMgr.transport("raceLegacy", cfg)
    expect((await raceTransport(cfg.url, { method: "GET" })).status).toBe(200)
    expect(observedNewGenDuringWrite).not.toBe("")
    expect(observedCurrentDuringWrite).toBe(true)
    await raceMgr.close()

    // 4. When legacy token hits 401 on the file-backed manager, refresh migrates `notion` in-place
    //    to the new hashed key in mcp-auth.json while keeping live transport valid and `sibling` untouched.
    const r2 = await transport(cfg.url, { method: "GET" })
    expect(r2.status).toBe(200)
    expect(await r2.text()).toBe("migrated-ok")
    expect(refreshed).toBe(2)

    expect(existsSync(legacyFile)).toBe(true)
    expect(existsSync(path.join(Global.Path.data, "mcp-oauth.json"))).toBe(false)
    const onDisk = JSON.parse(readFileSync(legacyFile, "utf8")) as Record<string, unknown>
    expect(onDisk.notion).toBeUndefined()
    expect(onDisk.sibling).toEqual(initialLegacy.sibling)
    const migratedValues = Object.values(onDisk).filter(
      (entry): entry is Record<string, unknown> => !!entry && typeof entry === "object" && "generation" in entry,
    )
    expect(migratedValues).toHaveLength(1)
    expect(migratedValues[0]?.legacy).toBeUndefined()
    // Migrated grant receives a fresh random generation (no longer "legacy:..."), while live transport stays valid.
    expect(String(migratedValues[0]?.generation)).not.toMatch(/^legacy:/)
    expect(await (await transport(cfg.url, { method: "GET" })).text()).toBe("migrated-ok")

    // Trailing-slash serverUrl normalization on legacy entries + client-only legacy reuse without re-registering DCR.
    const trailCfg = { type: "remote" as const, url: `${server.url.origin}/mcp` }
    let dcrPosts = 0
    const dcrServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url)
        if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ resource: `${u.origin}/mcp`, authorization_servers: [u.origin] })
        }
        if (u.pathname === "/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: u.origin,
            authorization_endpoint: `${u.origin}/auth`,
            token_endpoint: `${u.origin}/token`,
            registration_endpoint: `${u.origin}/register`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
          })
        }
        if (u.pathname === "/register") {
          dcrPosts++
          return Response.json({ client_id: "fresh-dcr" })
        }
        if (u.pathname === "/token") {
          const data = new URLSearchParams(await req.text())
          expect(data.get("client_id")).toBe("cached-legacy-dcr")
          return Response.json({ access_token: "reused-ok", token_type: "Bearer", expires_in: 3600 })
        }
        return new Response(null, { status: 404 })
      },
    })
    try {
      let clientOnlyStore: string | undefined = JSON.stringify({
        cachedDcr: {
          serverUrl: `${dcrServer.url.origin}/mcp/`,
          clientInfo: { clientId: "cached-legacy-dcr" },
        },
        trailTok: {
          serverUrl: `${trailCfg.url}/`,
          tokens: { accessToken: "legacy-access", expiresAt: Math.floor(Date.now() / 1000) + 3600 },
          clientInfo: { clientId: "legacy-cid" },
        },
      })
      const reuseMgr = new RemoteOAuth({
        read: () => clientOnlyStore,
        write: async (val) => {
          clientOnlyStore = val
        },
        async open(link) {
          const params = new URL(link).searchParams
          await fetch(`${params.get("redirect_uri")}?code=ok&state=${params.get("state")}`)
        },
      })
      expect(reuseMgr.authorized("trailTok", trailCfg)).toBe(true)
      await reuseMgr.login("cachedDcr", { type: "remote", url: `${dcrServer.url.origin}/mcp` }, "dcr")
      expect(dcrPosts).toBe(0)
      await reuseMgr.close()
    } finally {
      await dcrServer.stop(true)
    }

    // 4. Legacy entry missing clientId cannot refresh -> cleaned up and marked expired.
    const noClientTransport = manager.transport("noClient", cfg)
    await expect(noClientTransport(cfg.url, { method: "GET" })).rejects.toThrow("OAuth authentication required")
    expect(manager.authorized("noClient", cfg)).toBe(false)
    expect(manager.expired("noClient", cfg)).toBe(true)
    const afterInvalid = JSON.parse(readFileSync(legacyFile, "utf8")) as Record<string, unknown>
    expect(afterInvalid.noClient).toBeUndefined()

    // 5. forgetByName cleans up untouched legacy sibling entry too.
    await manager.forgetByName("sibling")
    await manager.forget("notion", cfg)
    expect(existsSync(legacyFile)).toBe(false)
  } finally {
    rmSync(legacyFile, { force: true })
    await server.stop(true)
  }
})

test("cross-origin 401 resource_metadata does not poison discovery, stale legacy DCR clientInfo auto-recovers, and exchangePrepared preserves unrelated legacy entries", async () => {
  let dcrPosts = 0
  let tokenAttempt = 0
  let stored: string | undefined
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          resource: `${u.origin}/mcp`,
          authorization_servers: [u.origin],
        })
      }
      if (u.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: u.origin,
          authorization_endpoint: `${u.origin}/auth`,
          token_endpoint: `${u.origin}/token`,
          registration_endpoint: `${u.origin}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        })
      }
      if (u.pathname === "/register") {
        dcrPosts++
        return Response.json({
          client_id: `fresh-dcr-${dcrPosts}`,
          redirect_uris: ["http://127.0.0.1:19876/mcp/oauth/callback"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        })
      }
      if (u.pathname === "/token") {
        const data = new URLSearchParams(await req.text())
        tokenAttempt++
        if (data.get("client_id") === "revoked-legacy-dcr") {
          return Response.json({ error: "invalid_client" }, { status: 400 })
        }
        return Response.json({
          access_token: `tok-${data.get("client_id")}`,
          token_type: "Bearer",
          expires_in: 3600,
        })
      }
      if (u.pathname === "/mcp") {
        if (req.headers.get("authorization") === "Bearer tok-fresh-dcr-1") {
          return new Response("ok", { status: 200 })
        }
        // Advertise a cross-origin resource_metadata URL that must be ignored rather than poisoning discovery.
        return new Response(null, {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="https://evil.example.org/.well-known/oauth-protected-resource", scope="mcp:read"`,
          },
        })
      }
      return new Response(null, { status: 404 })
    },
  })

  const cfg = { type: "remote" as const, url: `${server.url.origin}/mcp` }
  stored = JSON.stringify({
    srv: {
      serverUrl: cfg.url,
      clientInfo: { clientId: "revoked-legacy-dcr" },
    },
    otherUrl: {
      serverUrl: "https://other.example.org/mcp",
      tokens: { accessToken: "keep-me", expiresAt: Math.floor(Date.now() / 1000) + 3600 },
      clientInfo: { clientId: "other-cid" },
    },
  })
  const manager = new RemoteOAuth({
    read: () => stored,
    write: async (value) => {
      stored = value
    },
    async open(link) {
      const params = new URL(link).searchParams
      await fetch(`${params.get("redirect_uri")}?code=ok&state=${params.get("state")}`)
    },
  })

  try {
    // 1. Cross-origin 401 resource_metadata must not poison cached challenges; passive 401 still succeeds discovery.
    const transport = manager.transport("srv", cfg)
    await expect(transport(cfg.url, { method: "GET" })).rejects.toThrow("OAuth authentication required")

    // 2. First login reuses legacy clientInfo -> server rejects with invalid_client -> stale legacy entry is cleared.
    await expect(manager.login("srv", cfg, "dcr")).rejects.toThrow()
    expect(dcrPosts).toBe(0)
    expect(tokenAttempt).toBe(1)
    expect(JSON.parse(stored!).srv).toBeUndefined()

    // 3. Retry login automatically registers a fresh DCR client and succeeds.
    await manager.login("srv", cfg, "dcr")
    expect(dcrPosts).toBe(1)
    expect(manager.authorized("srv", cfg)).toBe(true)

    // 4. Logging into a different URL under name "otherUrl" must NOT erase the unrelated legacy entry for another URL.
    await manager.login("otherUrl", { ...cfg, oauth: { clientId: "fixed-new" } }, "auto")
    const parsed = JSON.parse(stored!) as Record<string, unknown>
    expect(parsed.otherUrl).toMatchObject({ serverUrl: "https://other.example.org/mcp" })
  } finally {
    await manager.close()
    await server.stop(true)
  }
})
