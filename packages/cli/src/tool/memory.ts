import { Effect } from "effect"
import z from "zod"
import { Memory } from "@/memory"
import DESCRIPTION from "./memory.txt"
import DESCRIPTION_CHECKPOINT from "./memory.checkpoint.txt"
import { withCheckpointDescription } from "./checkpoint-description"
import * as Tool from "./tool"

const parameters = z.object({
  operation: z.enum(["search"]).default("search"),
  query: z.string(),
  scope: z.enum(["global", "projects", "sessions", "cc"]).optional(),
  scope_id: z.string().optional().describe("Filter by scope ID (session ID, project ID or CC project slug)"),
  type: z.string().optional().describe("Filter by memory type (pinned, snapshot, learning, progress, free, ...)"),
  limit: z.number().optional().describe("Max results (default 10)"),
})

export const MemoryTool = Tool.define(
  "memory",
  Effect.gen(function* () {
    const memory = yield* Memory.Service
    return {
      description: withCheckpointDescription(DESCRIPTION, DESCRIPTION_CHECKPOINT),
      parameters,
      execute: (args: z.infer<typeof parameters>) =>
        Effect.gen(function* () {
          const results = yield* memory.search({
            query: args.query,
            scope: args.scope,
            scope_id: args.scope_id,
            type: args.type,
            limit: args.limit,
          })
          if (results.length === 0) {
            return {
              title: `Memory search: 0 results`,
              output: `No matches for "${args.query}".`,
              metadata: { count: 0 },
            }
          }
          const lines = [
            `Found ${results.length} match${results.length === 1 ? "" : "es"} (BM25-ranked, best first).`,
            ``,
          ]
          for (const r of results) {
            lines.push(`### ${r.path}`)
            lines.push(
              `Scope: ${r.scope}${r.scope_id ? `/${r.scope_id}` : ""}, Type: ${r.type}, Score: ${r.score.toFixed(3)}`,
            )
            lines.push(r.snippet)
            lines.push("")
          }
          return {
            title: `Memory search: ${results.length} result${results.length === 1 ? "" : "s"}`,
            output: lines.join("\n"),
            metadata: { count: results.length },
          }
        }),
    }
  }),
)
