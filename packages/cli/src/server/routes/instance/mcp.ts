import { Hono } from "hono"
import { describeRoute, validator, resolver } from "hono-openapi"
import z from "zod"
import { LoginRequired } from "@/mcp/remote-oauth"
import { MCP } from "@/mcp"
import { ConfigMCP } from "@/config/mcp"
import { errors } from "../../error"
import { lazy } from "@/util/lazy"
import { Effect } from "effect"
import { jsonRequest, runRequest } from "./trace"

export const McpRoutes = lazy(() =>
  new Hono()
    .get(
      "/",
      describeRoute({
        summary: "Get MCP status",
        description: "Get the status of all Model Context Protocol (MCP) servers.",
        operationId: "mcp.status",
        responses: {
          200: {
            description: "MCP server status",
            content: {
              "application/json": {
                schema: resolver(z.record(z.string(), MCP.Status)),
              },
            },
          },
        },
      }),
      async (c) =>
        jsonRequest("McpRoutes.status", c, function* () {
          const mcp = yield* MCP.Service
          return yield* mcp.status()
        }),
    )
    .post(
      "/",
      describeRoute({
        summary: "Add MCP server",
        description: "Dynamically add a new Model Context Protocol (MCP) server to the system.",
        operationId: "mcp.add",
        responses: {
          200: {
            description: "MCP server added successfully",
            content: {
              "application/json": {
                schema: resolver(z.record(z.string(), MCP.Status)),
              },
            },
          },
          ...errors(400),
        },
      }),
      validator(
        "json",
        z.object({
          name: z.string(),
          config: ConfigMCP.Info.zod,
        }),
      ),
      async (c) =>
        jsonRequest("McpRoutes.add", c, function* () {
          const { name, config } = c.req.valid("json")
          const mcp = yield* MCP.Service
          const result = yield* mcp.add(name, config)
          return result.status
        }),
    )
    .post(
      "/:name/auth",
      describeRoute({
        summary: "Start MCP OAuth",
        description: "Start OAuth authentication flow for a Model Context Protocol (MCP) server.",
        operationId: "mcp.auth.start",
        responses: {
          200: {
            description: "OAuth flow started",
            content: {
              "application/json": {
                schema: resolver(
                  z.object({
                    authorizationUrl: z.string().describe("URL to open in browser for authorization"),
                  }),
                ),
              },
            },
          },
          ...errors(400, 404),
        },
      }),
      validator("query", z.object({ registration: z.enum(["auto", "cimd", "dcr"]).optional() })),
      async (c) => {
        const name = c.req.param("name")
        const registration = c.req.valid("query").registration
        const result = await runRequest(
          "McpRoutes.auth.start",
          c,
          Effect.gen(function* () {
            const mcp = yield* MCP.Service
            const supports = yield* mcp.supportsOAuth(name)
            if (!supports) return { kind: "unsupported" as const }
            return yield* mcp.startAuth(name, registration).pipe(
              Effect.map((auth) => ({ kind: "ok" as const, auth })),
              Effect.catchDefect((defect) =>
                defect instanceof LoginRequired && defect.missing
                  ? Effect.succeed({ kind: "registration_required" as const, error: defect.message })
                  : Effect.die(defect),
              ),
            )
          }),
        )
        if (result.kind === "unsupported") {
          return c.json({ error: `MCP server ${name} does not support OAuth` }, 400)
        }
        if (result.kind === "registration_required") {
          return c.json({ error: result.error }, 400)
        }
        return c.json(result.auth)
      },
    )
    .post(
      "/:name/auth/callback",
      describeRoute({
        summary: "Complete MCP OAuth",
        description:
          "Complete OAuth authentication for a Model Context Protocol (MCP) server using the authorization code.",
        operationId: "mcp.auth.callback",
        responses: {
          200: {
            description: "OAuth authentication completed",
            content: {
              "application/json": {
                schema: resolver(MCP.Status),
              },
            },
          },
          ...errors(400, 404),
        },
      }),
      validator(
        "json",
        z.object({
          code: z.string().describe("Authorization code from OAuth callback"),
        }),
      ),
      async (c) =>
        jsonRequest("McpRoutes.auth.callback", c, function* () {
          const name = c.req.param("name")
          const { code } = c.req.valid("json")
          const mcp = yield* MCP.Service
          return yield* mcp.finishAuth(name, code)
        }),
    )
    .get(
      "/:name/tools",
      describeRoute({
        summary: "List MCP server tools",
        description: "List cached tool names and descriptions for a connected MCP server.",
        operationId: "mcp.tools",
        responses: {
          200: {
            description: "Tool list or unavailability",
            content: {
              "application/json": {
                schema: resolver(
                  z.union([
                    z.object({
                      ok: z.literal(true),
                      tools: z.array(z.object({ name: z.string(), description: z.string().optional() })),
                    }),
                    z.object({ ok: z.literal(false), error: z.string() }),
                  ]),
                ),
              },
            },
          },
        },
      }),
      async (c) =>
        jsonRequest("McpRoutes.tools", c, function* () {
          const mcp = yield* MCP.Service
          const tools = mcp.serverTools ? yield* mcp.serverTools(c.req.param("name")) : undefined
          return tools ? { ok: true as const, tools } : { ok: false as const, error: "MCP tools unavailable" }
        }),
    )
    .get(
      "/:name/auth/pending",
      describeRoute({
        summary: "Get pending MCP OAuth phase",
        description: "Check whether an OAuth login is currently starting or waiting for callback.",
        operationId: "mcp.auth.pending",
        responses: {
          200: {
            description: "Pending OAuth phase",
            content: {
              "application/json": {
                schema: resolver(z.object({ phase: z.enum(["starting", "waiting"]).nullable() })),
              },
            },
          },
        },
      }),
      (c) => c.json({ phase: MCP.pendingAuth(c.req.param("name")) ?? null }),
    )
    .post(
      "/:name/auth/reopen",
      describeRoute({
        summary: "Reopen pending MCP OAuth browser URL",
        description: "Reopen the active authorization URL for an in-flight MCP OAuth login.",
        operationId: "mcp.auth.reopen",
        responses: {
          200: {
            description: "Whether the browser URL was reopened",
            content: {
              "application/json": {
                schema: resolver(z.object({ ok: z.boolean() })),
              },
            },
          },
        },
      }),
      async (c) => c.json({ ok: await MCP.reopenAuth(c.req.param("name")) }),
    )
    .post(
      "/:name/auth/cancel",
      describeRoute({
        summary: "Cancel pending MCP OAuth login",
        description: "Abort an in-flight OAuth login for an MCP server.",
        operationId: "mcp.auth.cancel",
        responses: {
          200: {
            description: "OAuth login cancelled",
            content: {
              "application/json": {
                schema: resolver(z.object({ ok: z.literal(true) })),
              },
            },
          },
        },
      }),
      async (c) => {
        await MCP.cancelAuth(c.req.param("name"))
        return c.json({ ok: true as const })
      },
    )
    // Compatibility alias for callers using `/auth/tools` prior to `GET /:name/tools`.
    .get(
      "/:name/auth/tools",
      describeRoute({
        summary: "List tools for an OAuth-authenticated MCP server",
        description:
          "Compatibility alias for GET /:name/tools restricted to OAuth-authenticated remote MCP servers.",
        operationId: "mcp.auth.tools",
        responses: {
          200: {
            description: "Tool list or unavailability",
            content: {
              "application/json": {
                schema: resolver(
                  z.union([
                    z.object({
                      ok: z.literal(true),
                      tools: z.array(z.object({ name: z.string(), description: z.string().optional() })),
                    }),
                    z.object({ ok: z.literal(false), error: z.string() }),
                  ]),
                ),
              },
            },
          },
        },
      }),
      async (c) =>
        jsonRequest("McpRoutes.auth.tools", c, function* () {
          const mcp = yield* MCP.Service
          const tools = mcp.oauthTools ? yield* mcp.oauthTools(c.req.param("name")) : undefined
          return tools ? { ok: true as const, tools } : { ok: false as const, error: "OAuth tools unavailable" }
        }),
    )
    .get(
      "/oauth/incident/:session",
      describeRoute({
        summary: "Get OAuth expiry incident(s) for a session",
        description: "Return MCP server name(s) whose expired OAuth grant failed a tool call in this session.",
        operationId: "mcp.oauth.incident.get",
        responses: {
          200: {
            description: "Affected MCP server name(s) if any",
            content: {
              "application/json": {
                schema: resolver(z.object({ name: z.string().optional(), names: z.array(z.string()).optional() })),
              },
            },
          },
        },
      }),
      async (c) =>
        jsonRequest("McpRoutes.incident", c, function* () {
          const mcp = yield* MCP.Service
          const names = mcp.oauthIncidents ? yield* mcp.oauthIncidents(c.req.param("session")) : []
          return names.length ? { name: names[0], names } : { name: undefined }
        }),
    )
    .delete(
      "/oauth/incident/:session",
      describeRoute({
        summary: "Dismiss OAuth expiry incident for a session",
        description: "Clear the OAuth expiry incident for a session (all or matching optional server name).",
        operationId: "mcp.oauth.incident.dismiss",
        responses: {
          200: {
            description: "Incident dismissed",
            content: {
              "application/json": {
                schema: resolver(z.object({ ok: z.literal(true) })),
              },
            },
          },
        },
      }),
      async (c) =>
        jsonRequest("McpRoutes.dismiss", c, function* () {
          const mcp = yield* MCP.Service
          if (mcp.oauthIncident) yield* mcp.oauthIncident(c.req.param("session"), c.req.query("name") ?? true)
          return { ok: true as const }
        }),
    )
    .post(
      "/:name/auth/authenticate",
      describeRoute({
        summary: "Authenticate MCP OAuth",
        description: "Start OAuth flow and wait for callback (opens browser)",
        operationId: "mcp.auth.authenticate",
        responses: {
          200: {
            description: "OAuth authentication completed",
            content: {
              "application/json": {
                schema: resolver(MCP.Status),
              },
            },
          },
          ...errors(400, 404),
        },
      }),
      validator("query", z.object({ registration: z.enum(["auto", "cimd", "dcr"]).optional() })),
      async (c) => {
        const name = c.req.param("name")
        const result = await runRequest(
          "McpRoutes.auth.authenticate",
          c,
          Effect.gen(function* () {
            const mcp = yield* MCP.Service
            const supports = yield* mcp.supportsOAuth(name)
            if (!supports) return { supports }
            return {
              supports,
              status: yield* mcp.authenticate(name, c.req.valid("query").registration),
            }
          }),
        )
        if (!result.supports) {
          return c.json({ error: `MCP server ${name} does not support OAuth` }, 400)
        }
        return c.json(result.status)
      },
    )
    .delete(
      "/:name/auth",
      describeRoute({
        summary: "Remove MCP OAuth",
        description: "Remove OAuth credentials for an MCP server",
        operationId: "mcp.auth.remove",
        responses: {
          200: {
            description: "OAuth credentials removed",
            content: {
              "application/json": {
                schema: resolver(z.object({ success: z.literal(true) })),
              },
            },
          },
          ...errors(404),
        },
      }),
      async (c) =>
        jsonRequest("McpRoutes.auth.remove", c, function* () {
          const name = c.req.param("name")
          const mcp = yield* MCP.Service
          yield* mcp.removeAuth(name)
          return { success: true as const }
        }),
    )
    .post(
      "/:name/connect",
      describeRoute({
        description: "Connect an MCP server",
        operationId: "mcp.connect",
        responses: {
          200: {
            description: "MCP server connected successfully",
            content: {
              "application/json": {
                schema: resolver(z.boolean()),
              },
            },
          },
        },
      }),
      validator("param", z.object({ name: z.string() })),
      async (c) =>
        jsonRequest("McpRoutes.connect", c, function* () {
          const { name } = c.req.valid("param")
          const mcp = yield* MCP.Service
          yield* mcp.connect(name)
          return true
        }),
    )
    .post(
      "/:name/disconnect",
      describeRoute({
        description: "Disconnect an MCP server",
        operationId: "mcp.disconnect",
        responses: {
          200: {
            description: "MCP server disconnected successfully",
            content: {
              "application/json": {
                schema: resolver(z.boolean()),
              },
            },
          },
        },
      }),
      validator("param", z.object({ name: z.string() })),
      async (c) =>
        jsonRequest("McpRoutes.disconnect", c, function* () {
          const { name } = c.req.valid("param")
          const mcp = yield* MCP.Service
          yield* mcp.disconnect(name)
          return true
        }),
    ),
)
