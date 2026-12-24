import { request } from "node:http"
import { test, expect, describe, afterEach } from "bun:test"
import { McpOAuthCallback, parseRedirectUri } from "../../src/mcp/oauth-callback"

describe("parseRedirectUri", () => {
  test("returns defaults when no URI provided", () => {
    const result = parseRedirectUri()
    expect(result.port).toBe(19876)
    expect(result.path).toBe("/mcp/oauth/callback")
  })

  test("parses port and path from URI", () => {
    const result = parseRedirectUri("http://127.0.0.1:8080/oauth/callback")
    expect(result.port).toBe(8080)
    expect(result.path).toBe("/oauth/callback")
  })

  test("returns defaults for invalid URI", () => {
    const result = parseRedirectUri("not-a-valid-url")
    expect(result.port).toBe(19876)
    expect(result.path).toBe("/mcp/oauth/callback")
  })
})

describe("McpOAuthCallback.ensureRunning", () => {
  afterEach(async () => {
    await McpOAuthCallback.stop()
  })

  test("starts server with custom redirectUri port and path", async () => {
    const bound = await McpOAuthCallback.ensureRunning("http://127.0.0.1:18000/custom/callback")
    expect(bound).toBe("http://127.0.0.1:18000/custom/callback")
    expect(McpOAuthCallback.isRunning()).toBe(true)
  })

  test("falls back to an ephemeral loopback port when default 19876 is occupied", async () => {
    const { createServer } = await import("node:net")
    const blocker = createServer()
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject)
      blocker.listen(19876, "127.0.0.1", () => resolve())
    })
    try {
      const bound = await McpOAuthCallback.ensureRunning(undefined, { allowFallback: true })
      const parsed = new URL(bound)
      expect(parsed.hostname).toBe("127.0.0.1")
      expect(parsed.pathname).toBe("/mcp/oauth/callback")
      expect(Number(parsed.port)).toBeGreaterThan(0)
      expect(Number(parsed.port)).not.toBe(19876)
      // Reusing fallback while running returns the same bound URL.
      expect(await McpOAuthCallback.ensureRunning(undefined, { allowFallback: true })).toBe(bound)
    } finally {
      await McpOAuthCallback.stop()
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })
})

// Exercise the loopback listener with exact browser headers, including a
// serialized opaque Origin after the consent form redirects across origins.
describe("OAuth callback navigation", () => {
  const redirect = "http://127.0.0.1:18000/custom/callback"
  const valid = redirect + "?state=pending&code=approved"

  function send(url: string, headers: Record<string, string> = {}, method = "GET") {
    return new Promise<{ status: number | undefined; body: string; type?: string }>((resolve, reject) => {
      const req = request(url, { method, headers }, (res) => {
        let body = ""
        res.setEncoding("utf8")
        res.on("data", (chunk) => {
          body += chunk
        })
        res.on("error", reject)
        res.on("end", () => resolve({ status: res.statusCode, body, type: res.headers["content-type"] }))
      })
      req.on("error", reject)
      req.end()
    })
  }

  afterEach(() => McpOAuthCallback.stop())

  test("non-callback paths and missing state have distinct responses", async () => {
    await McpOAuthCallback.ensureRunning(redirect)
    expect((await send(new URL("/favicon.ico", redirect).href)).status).toBe(404)
    const missing = await send(redirect + "?code=approved")
    expect(missing.status).toBe(400)
    expect(missing.type).toContain("text/html")
    expect(missing.body).toContain("Missing required state")
  })

  test("invalid requests do not consume a pending login and a navigation can complete it exactly once", async () => {
    await McpOAuthCallback.ensureRunning(redirect)
    const pending = McpOAuthCallback.waitForCallback("pending", "example").catch(() => undefined)
    const navigation = { Origin: "null", "Sec-Fetch-Mode": "navigate" }
    expect((await send(valid, { Origin: "https://example.org" })).status).toBe(400)
    expect((await send(valid, { "Sec-Fetch-Mode": "no-cors" })).status).toBe(400)
    expect((await send(valid, { "Sec-Fetch-Mode": "cors" })).status).toBe(400)
    expect((await send(valid, { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "cross-site" })).status).toBe(400)
    expect((await send(valid, { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "same-origin" })).status).toBe(400)
    expect((await send(valid, { ...navigation, "Sec-Fetch-Mode": "cors" })).status).toBe(400)
    expect((await send(valid, { ...navigation, "Sec-Fetch-Mode": "no-cors" })).status).toBe(400)
    expect((await send(valid, { Host: "example.org" })).status).toBe(400)
    expect((await send(valid, navigation, "POST")).status).toBe(400)
    expect((await send(valid + "&state=pending", navigation)).status).toBe(400)
    expect((await send(valid + "&code=second", navigation)).status).toBe(400)
    expect((await send(valid + "&error=access_denied", navigation)).status).toBe(400)
    expect((await send(redirect + "?state=pending&error=a&error=b", navigation)).status).toBe(400)
    expect((await send(redirect + "?state=unknown&code=approved", navigation)).status).toBe(400)
    expect((await send(valid, navigation)).status).toBe(200)
    expect(await pending).toBe("approved")
    expect((await send(valid, navigation)).status).toBe(400)
  })

  test("stopIfIdle preserves active waits until navigation callback completes", async () => {
    await McpOAuthCallback.ensureRunning(redirect)
    const pending = McpOAuthCallback.waitForCallback("pending", "example")
    await McpOAuthCallback.stopIfIdle()
    expect(McpOAuthCallback.isRunning()).toBe(true)
    const res = await send(valid, { "Sec-Fetch-Mode": "navigate" })
    expect(res.status).toBe(200)
    expect(await pending).toBe("approved")
    await McpOAuthCallback.stopIfIdle()
    expect(McpOAuthCallback.isRunning()).toBe(false)
  })

  test("acquire() lease keeps callback server alive across concurrent stopIfIdle() before waitForCallback(), and accepts mixed-case localhost Host", async () => {
    const lease = await McpOAuthCallback.acquire(redirect)
    try {
      // Even with zero pendingAuths (e.g. mid-DCR), stopIfIdle() must not tear down the leased server.
      await McpOAuthCallback.stopIfIdle()
      expect(McpOAuthCallback.isRunning()).toBe(true)

      // Reusing the same port with `localhost` accepts mixed-case Host header.
      const localhostRedirect = "http://localhost:18000/custom/callback"
      const lease2 = await McpOAuthCallback.acquire(localhostRedirect)
      const pending = McpOAuthCallback.waitForCallback("mixed-case", "example")
      const res = await send(`${localhostRedirect}?state=mixed-case&code=ok-lc`, { Host: "LOCALHOST:18000" })
      expect(res.status).toBe(200)
      expect(await pending).toBe("ok-lc")

      await lease2.release()
      // First lease is still held, so server remains running until it releases too.
      expect(McpOAuthCallback.isRunning()).toBe(true)
    } finally {
      await lease.release()
    }
    expect(McpOAuthCallback.isRunning()).toBe(false)
  })

  test("waitForCallback cancels any prior pending state for the same mcpName", async () => {
    await McpOAuthCallback.ensureRunning(redirect)
    const first = McpOAuthCallback.waitForCallback("state-1", "same-mcp").catch((e: Error) => e.message)
    const second = McpOAuthCallback.waitForCallback("state-2", "same-mcp")
    expect(await first).toBe("Authorization cancelled")
    expect((await send(`${redirect}?state=state-1&code=stale`)).status).toBe(400)
    expect((await send(`${redirect}?state=state-2&code=fresh`)).status).toBe(200)
    expect(await second).toBe("fresh")
  })

  test("supports navigation without fetch metadata and rejects replay of denial", async () => {
    await McpOAuthCallback.ensureRunning(redirect)
    const first = McpOAuthCallback.waitForCallback("pending", "example").catch(() => undefined)
    expect((await send(valid, { Origin: "null" })).status).toBe(200)
    expect(await first).toBe("approved")
    const denied = McpOAuthCallback.waitForCallback("other", "example").catch((error: Error) => error.message)
    const decline = redirect + "?state=other&error=access_denied"
    expect((await send(decline)).status).toBe(200)
    expect(await denied).toBe("Authorization denied")
    expect((await send(decline)).status).toBe(400)
  })

  test("serializes stop and immediate restart without port-in-use errors", async () => {
    await McpOAuthCallback.ensureRunning(redirect)
    const stopping = McpOAuthCallback.stop()
    const restarting = McpOAuthCallback.ensureRunning(redirect)
    await Promise.all([stopping, restarting])
    expect(McpOAuthCallback.isRunning()).toBe(true)
  })
})
