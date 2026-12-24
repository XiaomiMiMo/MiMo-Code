import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { MCP } from "../../src/mcp"
import { McpOAuth } from "../../src/mcp/remote-oauth"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(MCP.defaultLayer, CrossSpawnSpawner.defaultLayer))

function createHeaderCapturingServer() {
  const captured: Array<{ authorization: string | null; custom: string | null; method: string }> = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      captured.push({
        authorization: request.headers.get("authorization"),
        custom: request.headers.get("x-custom-header"),
        method: request.method,
      })
      if (request.method !== "POST") return new Response(null, { status: 405 })
      const msg = (await request.json()) as { id?: number; method: string }
      if (msg.id == null) return new Response(null, { status: 202 })
      const result =
        msg.method === "initialize"
          ? {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "header-server", version: "1" },
            }
          : { tools: [] }
      return Response.json({ jsonrpc: "2.0", id: msg.id, result })
    },
  })
  return { server, captured }
}

it.live("headers are passed to transports when oauth is enabled (default)", () =>
  Effect.gen(function* () {
    const { server, captured } = yield* Effect.acquireRelease(
      Effect.sync(() => createHeaderCapturingServer()),
      ({ server }) => Effect.promise(() => server.stop(true)),
    )
    yield* Effect.addFinalizer(() => Effect.promise(() => McpOAuth.reset()))

    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service
        yield* mcp.add("test-server-auth-header", {
          type: "remote",
          url: `${server.url.origin}/mcp`,
          headers: {
            Authorization: "Bearer test-token",
            "X-Custom-Header": "custom-value",
          },
        })
        expect(captured.length).toBeGreaterThanOrEqual(1)
        expect(captured[0]).toMatchObject({
          authorization: "Bearer test-token",
          custom: "custom-value",
        })

        // Custom header without Authorization keeps native OAuth enabled while still forwarding custom headers.
        captured.length = 0
        yield* mcp.add("test-server-custom-header", {
          type: "remote",
          url: `${server.url.origin}/mcp`,
          headers: {
            "X-Custom-Header": "oauth-custom",
          },
        })
        expect(captured.length).toBeGreaterThanOrEqual(1)
        expect(captured[0]).toMatchObject({
          authorization: null,
          custom: "oauth-custom",
        })
        expect(yield* mcp.supportsOAuth("test-server-custom-header")).toBe(true)
        expect(yield* mcp.supportsOAuth("test-server-auth-header")).toBe(false)
      }),
    )
  }),
)

it.live("headers are passed to transports when oauth is explicitly disabled", () =>
  Effect.gen(function* () {
    const { server, captured } = yield* Effect.acquireRelease(
      Effect.sync(() => createHeaderCapturingServer()),
      ({ server }) => Effect.promise(() => server.stop(true)),
    )

    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service
        yield* mcp.add("test-server-no-oauth", {
          type: "remote",
          url: `${server.url.origin}/mcp`,
          oauth: false,
          headers: {
            Authorization: "Bearer test-token",
          },
        })
        expect(captured.length).toBeGreaterThanOrEqual(1)
        expect(captured[0]).toMatchObject({
          authorization: "Bearer test-token",
          custom: null,
        })
        expect(yield* mcp.supportsOAuth("test-server-no-oauth")).toBe(false)
      }),
    )
  }),
)

it.live("no custom headers sent when headers are not provided", () =>
  Effect.gen(function* () {
    const { server, captured } = yield* Effect.acquireRelease(
      Effect.sync(() => createHeaderCapturingServer()),
      ({ server }) => Effect.promise(() => server.stop(true)),
    )

    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const mcp = yield* MCP.Service
        yield* mcp.add("test-server-no-headers", {
          type: "remote",
          url: `${server.url.origin}/mcp`,
        })
        expect(captured.length).toBeGreaterThanOrEqual(1)
        expect(captured[0]).toMatchObject({
          authorization: null,
          custom: null,
        })
      }),
    )
  }),
)
