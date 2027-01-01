import { Effect, Deferred } from "effect"
import { Session } from "@/session"
import { Provider } from "@/provider"
import { prefixCaptureRef } from "@/session/prefix-capture-ref"
import type { ForkContext, Interface as ActorInterface } from "@/actor/spawn"
import type { SessionID, MessageID } from "../session/schema"
import type { ProviderID, ModelID } from "../provider/schema"

function SIDE_QUESTION_PROMPT(question: string): string {
  return [
    "<system-reminder>",
    "This is a SIDE QUESTION about the session above (a frozen snapshot of its history).",
    "The workspace is shared.",
    "Do not continue or resume the session's underlying task. Answer the question, then stop.",
    "</system-reminder>",
    "",
    question,
  ].join("\n")
}

// Answer in an ephemeral child using the target's frozen history. Tool calls
// share the workspace. The fork leaves the target conversation and turn alone.
export function forkQuery(deps: {
  sessions: Session.Interface
  provider: Provider.Interface
  actor: ActorInterface
}, targetSessionID: SessionID, question: string, selectedModel?: { providerID: ProviderID; modelID: ModelID }) {
  return Effect.gen(function* () {
    // a. Resolve the target's persisted history and the slice to snapshot.
    // A peer actor runs with actorID === its own sessionID, so SessionPrompt
    // persists its turns under agent_id = <targetSessionID> — NOT "main".
    // Read ALL slices, then pick the slice that actually holds the target's
    // conversation: "main" for a main session, else the peer's own-session slice.
    const all = yield* deps.sessions.messages({ sessionID: targetSessionID, agentID: "*" })
    const sliceOf = (agentID: string) =>
      all.filter((m) => (m.info.agentID ?? "main") === agentID)
    const mainSlice = sliceOf("main")
    // Prefer "main" when it carries real activity; otherwise fall back to the
    // peer child's own-session slice (agent_id === targetSessionID).
    const msgs = mainSlice.some((m) => m.info.role === "user") ? mainSlice : sliceOf(targetSessionID)
    const watermark = msgs.at(-1)?.info.id
    // Graceful: a target whose selected slice has no history (or no user
    // message) can't be snapshotted — buildPrefix needs a user message and
    // there is nothing to ask about. Answer directly instead of spawning.
    const hasUserMessage = msgs.some((m) => m.info.role === "user")
    if (!watermark || msgs.length === 0 || !hasUserMessage)
      return `(session ${targetSessionID} has no activity yet — nothing to ask about.)`

    // b. Use the target's last assistant for both the prefix and the fork.
    const lastAssistant = msgs.findLast((m) => m.info.role === "assistant")
    const agentName = (lastAssistant?.info as { agent?: string } | undefined)?.agent ?? "build"

    // Capture and run the fork with the same model.
    const model = selectedModel ?? (yield* deps.provider.defaultModel())
    const providerID = model.providerID as ProviderID
    const modelID = model.modelID as ModelID

    // c. Build the frozen ForkContext via the late-bound prefix captor. If the
    // ref is unset (SessionPrompt.layer not running) we can't snapshot — degrade
    // gracefully rather than spawn a fork that would fail its runLoop.
    const buildPrefix = prefixCaptureRef.current
    if (!buildPrefix) return "(fork-query unavailable: prefix capture not initialized)"
    const prefix = yield* buildPrefix({
      sessionID: targetSessionID,
      agentName,
      providerID,
      modelID,
      msgs,
    })
    const forkCtx = {
      system: prefix.system,
      tools: prefix.tools,
      inheritedMessages: prefix.inheritedMessages,
      parentPermission: prefix.parentPermission,
      watermarkMsgID: watermark as MessageID,
      model: { providerID, modelID },
    } satisfies ForkContext

    // d. Ephemeral child session under the target hosts the query actor (like
    // checkpoint-writer). Parented to the target keeps it discoverable/cleanable.
    const childSession = yield* deps.sessions.create({
      parentID: targetSessionID,
      title: `ask: ${question.slice(0, 40)}`,
    })

    // e. Wait for the ephemeral actor to return its answer.
    const result = yield* deps.actor.spawn({
      mode: "subagent",
      sessionID: childSession.id,
      parentSessionID: targetSessionID,
      agentType: agentName,
      description: "fork-query",
      task: SIDE_QUESTION_PROMPT(question),
      context: "full",
      model: { providerID, modelID },
      background: false,
      lifecycle: "ephemeral",
      forkContext: forkCtx,
    })
    const outcome = yield* Deferred.await(result.outcome)
    if (outcome.status === "success") return outcome.finalText ?? "(no answer)"
    const reason = outcome.status === "failure" ? outcome.error : outcome.status
    return `(fork-query failed: ${reason})`
  })
}

