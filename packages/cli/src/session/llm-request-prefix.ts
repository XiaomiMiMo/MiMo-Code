import { Effect } from "effect"
import { tool, type Tool as AITool } from "ai"
import z from "zod"
import { MessageV2 } from "./message-v2"
import type { SessionID } from "./schema"
import type { Agent } from "../agent/agent"
import type { Provider } from "../provider"
import { LLM } from "./llm"
import { Tool, ToolRegistry } from "../tool"
import { ProviderTransform } from "../provider"
import { ToolCompat } from "../util"
import type { PromptConfig } from "./session"

/**
 * Build the LLM request prefix (system + tools + inheritedMessages) from the
 * given msgs array. Given identical inputs this returns deep-equal output
 * (modulo plugin trigger determinism, which is the only external non-determinism
 * source).
 *
 * Used by:
 *   - parent runLoop, to construct its own request
 *   - tryStartCheckpointWriter, to capture a frozen ForkContext at spawn time
 *
 * Both call sites must use this same function — the byte-equal invariant
 * across parent and fork is a structural consequence, not a separate assertion.
 * Exception: the parent runLoop sets `collapseCheckpointTail: true` so the model
 * sees a rebuild-tail activity log instead of hollow tool pairs; the checkpoint
 * writer leaves it off so it still writes from full-fidelity history. When a
 * prior checkpoint exists, parent/writer inheritedMessages therefore diverge by
 * design (checkpoint quality beats prefix-cache parity on the rebuild path).
 *
 * Slicing (e.g. for fork capture at a watermark) is a caller concern; callers
 * pass the already-sliced msgs. ForkContext.watermarkMsgID is a boundary marker
 * on the fork context, not a parameter here.
 */
export const buildLLMRequestPrefix = Effect.fn("Session.buildLLMRequestPrefix")(function* (input: {
  sessionID: SessionID
  agent: Agent.Info
  runtimePermission?: Agent.Info["permission"]
  model: Provider.Model
  languageProvider?: string
  msgs: MessageV2.WithParts[]
  /**
   * Caller-built system-tail parts. Currently environment/format, then
   * instruction files. Caller is responsible for the ordering and content.
   */
  additions: string[]
  /** Frozen Session/Fork system; bypasses all system regeneration when present. */
  prebuiltSystem?: string[]
  prompt?: PromptConfig
  /**
   * Collapse the tail of a legacy rebuild boundary (one stamped before the
   * tail it digests) into its activity log. Enable for the main-agent runLoop;
   * leave off for checkpoint-writer fork capture so the writer still sees
   * full-fidelity recent history.
   */
  collapseCheckpointTail?: boolean
  /**
   * Build schema-only tool definitions alongside system/messages. Fork capture
   * needs this; the main runLoop already resolved runtime tools with `execute`
   * closures and discards `prefix.tools`, so passing `false` skips redundant
   * `z.toJSONSchema` work on every step.
   */
  includeTools?: boolean
  trustedUrls?: Set<string>
  verifiedRawBase64?: Set<string>
}) {
  const llm = yield* LLM.Service
  const toolRegistry = yield* ToolRegistry.Service

  // Always use full msgs — slicing is a fork-capture concern that lives at the
  // caller (ForkContext.watermarkMsgID is a boundary marker, not a slice arg).
  // See spec changelog at docs/superpowers/specs/2026-05-26-fork-agent-prefix-cache-design.md
  const inheritedMessages = yield* MessageV2.toModelMessagesEffect(input.msgs, input.model, {
    collapseCheckpointTail: input.collapseCheckpointTail,
    languageProvider: input.languageProvider,
    trustedUrls: input.trustedUrls,
    verifiedRawBase64: input.verifiedRawBase64,
  })

  // Find the last user message; required for system "user.system" pass-through
  const lastUserMsg = input.msgs.findLast((m) => m.info.role === "user")
  if (!lastUserMsg)
    return yield* Effect.die(new Error("buildLLMRequestPrefix: no user message in msgs"))
  const lastUser = input.prompt
    ? {
        ...(lastUserMsg.info as MessageV2.User),
        system: input.prompt.system,
        systemMode: input.prompt.systemMode,
        harness: input.prompt.harness,
      }
    : (lastUserMsg.info as MessageV2.User)

  // Build system using LLM.buildSystemArray (single source of truth shared with stream())
  const system =
    input.prebuiltSystem ??
    (yield* llm.buildSystemArray({
      agent: input.agent,
      model: input.model,
      system: input.additions,
      user: lastUser,
      sessionID: input.sessionID as string,
      agentID: lastUser.agentID,
    }))

  const tools: Record<string, AITool> = {}
  if (input.includeTools !== false) {
    // Resolve tools using parent agent's permission and toolAllowlist
    const toolDefs = yield* toolRegistry.tools({
      mentionedAgents: Tool.mentionedAgents(input.msgs),
      modelID: input.model.id,
      apiModelID: input.model.api.id,
      family: input.model.family,
      providerID: input.model.providerID,
      agent: input.runtimePermission ? { ...input.agent, permission: input.runtimePermission } : input.agent,
      harness: lastUser.harness,
    })
    for (const item of toolDefs) {
      const schema = ProviderTransform.schema(input.model, z.toJSONSchema(item.parameters))
      tools[item.id] = tool({
        description: item.description,
        inputSchema: ToolCompat.toolJsonSchema(schema),
      })
    }
  }

  return { system, tools, inheritedMessages }
})
