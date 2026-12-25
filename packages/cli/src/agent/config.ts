import type { Info } from "./agent"

/** Agent types that are spawned by the runtime (prune, scheduler, system code),
 *  NOT by the model. They get tool whitelist defaults and are skipped by
 *  prune/bootstrap/memory/recall scans.
 */
export const SYSTEM_SPAWNED_AGENT_TYPES: ReadonlySet<string> = new Set(["checkpoint-writer", "dream", "distill"])

/** Forked system actors retain the parent's schema for prefix-cache parity.
 * Their actual tools are restricted by the runtime whitelist. */
export function sendOnlyActor(agent: Pick<Info, "name" | "mode">) {
  return agent.mode === "subagent" && !SYSTEM_SPAWNED_AGENT_TYPES.has(agent.name)
}

/** Background actor subagents still have an attached client to answer asks.
 * Other background actors can only reuse existing parent grants; system agents
 * remain non-interactive even when a parent grant is available.
 */
export function decideAskRouting(input: {
  askActor?: { agent: string; background: boolean; mode: string; parentActorID?: string }
  sessionParentID?: string
  /** Current session id. Same-session actor subagents share the parent session
   *  (sessionParentID is empty on a root session); their grants are published
   *  under this id, so it is the inherit parent for that case. */
  sessionID?: string
  agentName: string
}): { interactive: boolean; inherit?: { parentSessionID: string } } {
  const isSystemAgent = input.askActor
    ? SYSTEM_SPAWNED_AGENT_TYPES.has(input.askActor.agent)
    : SYSTEM_SPAWNED_AGENT_TYPES.has(input.agentName)
  if (isSystemAgent) return { interactive: false }
  const interactive = !input.askActor?.background || input.askActor.mode === "subagent"
  // Only same-session subagents may use their own session as the grant source.
  const inheritParent =
    input.sessionParentID ?? (input.askActor?.mode === "subagent" ? input.sessionID : undefined)
  if (inheritParent) {
    return { interactive, inherit: { parentSessionID: inheritParent } }
  }
  return { interactive }
}
