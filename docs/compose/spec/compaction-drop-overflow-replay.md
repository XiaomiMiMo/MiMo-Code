---
feature: compaction-drop-overflow-replay
status: delivered
updated: 2026-11-30
source: https://github.com/XiaomiMiMo/MiMo-Code/pull/2888
---

# Drop Provider-Overflow Compaction User Replay

## Report

**What was built** — Removed the provider-overflow user-replay mechanism completely from `SessionCompaction.process` so `provider-overflow` compaction follows the same summarize + continue path as regular `automatic` compaction with zero schema/SDK changes and zero client changes. Overflow compaction now summarizes the full turn (including completed tool steps) after shrinking oversized tool results (`shrinkLargeToolResults`) and stripping media (`stripMedia: true`), preserves `format`/`tools`/`task_id` on `compaction_continue`, and skips `compaction_continue` when a non-cancelled user message arrived mid-compaction (`InboxTable`-aware `hasArrivedUser`). Updated `compaction.txt`, `buildSummaryMessage`, and overflow `compaction_continue` prompts to state factually that earlier messages and inline attachments were compacted and can be inspected via the `history` tool or file paths. Added an extreme fallback when the summarization call itself overflows: persists a minimal summary embedding an actionable `history` `operation="around"` + `message_id` anchor (plus deterministic `buildFileManifest`) and continues the turn instead of stranding the session.

**Verification** — Run in `.worktrees/compaction-drop-overflow-replay` on HEAD `d9bc41a3`:
- `packages/cli`: `bun test test/session/compaction-projection.test.ts test/session/turn-queue-admission.test.ts test/session/message-v2.test.ts test/inbox/queue-spec-points.test.ts test/session/compaction-agent-scope.test.ts --timeout 60000` — PASS (101 pass, 0 fail)
- `packages/cli`: `bun test test/session/prompt-effect.test.ts -t "compaction" --timeout 60000` — PASS (11 pass, 0 fail)
- `packages/cli`: `bun run typecheck` (`tsgo --noEmit`) — PASS (0 errors)
- `git diff --check` — PASS
- Independent review (`review-drop-replay` → fix `d9bc41a3` → `review-drop-replay-2`): PASS (0 critical, 0 major, 0 minor findings).

## [S1] Problem

When `SessionCompaction.process` runs on `provider-overflow`, it previously sliced the last user turn out of the summarization history (`scoped.slice(0, i)`) and cloned that user message as a brand-new persisted `UserMessage` after the compaction summary:

1. **Progress loss & model confusion**: If provider overflow happens mid-turn after several tool calls, slicing before the last user message drops every completed assistant/tool step from that turn out of the summary and re-injects the bare original prompt without temporal context, causing the model to redo completed work.
2. **Duplicate user bubbles & false `queued` / steer state**: The cloned `UserMessage` carries non-synthetic text/file parts with no inbox receipt, so clients (Desktop / TUI), title generation, timeline, undo, and transcript export treat it as a duplicate user message or pending steer, while duplicating media `file` parts in SQLite.
3. **Redundant `compaction_continue` on concurrent steer**: During auto-compaction, if a real user message arrived mid-compaction, `compaction.ts` still appended a synthetic `compaction_continue` message.

Compaction is inherently lossy, and the agent already has tools to retrieve exact history (`history`) and read disk-backed attachments by path (`read`, `read_image`, `read_audio`, `read_video`). Maintaining a separate user-replay mechanism is unnecessary.

## [S2] Design

Remove the overflow user-replay mechanism completely so `provider-overflow` compaction follows the same summarize + continue path as regular `automatic` compaction, with zero new schema fields and zero client changes.

### [S2.1] Unified summarization without user replay

- In `packages/cli/src/session/compaction.ts`:
  - Remove the `input.overflow` history-slicing (`replay`) logic and the post-compaction user message cloning branch.
  - Summarize the full `scoped` history before the compaction boundary (including the latest user turn and any completed tool steps).
  - Under `input.overflow`, apply the existing `shrinkLargeToolResults(history)` before `toModelMessagesEffect(..., { stripMedia: true })` so oversized tool outputs do not cause the summarization call itself to overflow while preserving the turn skeleton.
  - Preserve `requestUser.info.format`, `requestUser.info.tools`, and `requestUser.info.task_id ?? userMessage.task_id` on the synthetic `compaction_continue` user message so structured output, tool flags, and task identity survive compaction.

### [S2.2] Clear compaction prompts & summary wrapper

- In `packages/cli/src/agent/prompt/compaction.txt`:
  - Explicitly instruct the compaction agent to preserve the latest unfinished user request (key constraints and any local file or attachment paths mentioned) alongside completed and remaining work, noting that subsequent turns start from the summary in place of earlier user messages and inline attachments.
- In `buildSummaryMessage` (`packages/cli/src/session/compaction.ts`):
  - State factually that earlier messages (including prior user prompts and inline attachments) have been compacted into the summary below, and that exact earlier details or attachments can be inspected via the `history` tool or by reading files by path. Do not mention removed/absent harness behaviors.
- In `compaction_continue` text:
  - For `input.overflow`, state that the previous request exceeded the provider's context limit and was compacted, directing the model to read mentioned files/media by path or via the `history` tool (or explain to the user if an attachment remains too large).

### [S2.3] Summary-call overflow fallback

- When `compactionPart` is present and the summarization LLM call itself still returns `result === "overflow"` (even after `stripMedia` + `shrinkLargeToolResults`):
  - Do not roll back and strand the session.
  - Clear `processor.message.error`, set `finish = "stop"` and `time.completed`, persist a fallback text part on the summary assistant message (`msg.id`) so `toModelMessages` retains the projected summary, and commit `compactionPart.projection` with the deterministic `buildFileManifest(history)` and a fallback summary instructing the model to call `history` with `operation="around"` and `message_id="<requestUser.info.id>"` (with session ID) to inspect the latest user request and recent steps before continuing.
  - Continue through the normal post-projection `input.auto` / `Event.Compacted` path and return `"continue"`.
- Keep rollback behavior when `!compactionPart` or for other failure outcomes (`text-repeat`, `stop`, empty summary).

### [S2.4] Inbox-aware `hasArrivedUser` guard

- Compute `hasArrivedUser` over `arrived` (messages added after `snapshotLen`, excluding the summary message):
  - Candidate messages satisfy `role === "user" && !isBoundaryUser(m) && !isSyntheticOnlyUser(m) && !m.info.provenance` (reusing `isBoundaryUser` from `tail-digest.ts`).
  - Query `InboxTable` scoped to `(receiver_session_id, receiver_actor_id, input_message_id)`:
    - If inbox rows exist, count the message only when at least one row is neither `cancelled` nor `rejected`.
    - If no inbox row exists (direct persisted message), count it only when retained in `tail`.
- Skip injecting synthetic `compaction_continue` when `hasArrivedUser` is true.

## [S3] Out of Scope

- Adding new schema fields to `MessageV2.User` or `CompactionPart.projection`, or regenerating SDK types.
- Adding disk persistence for clipboard-only TUI media attachments.
- Modifying TUI or Desktop client renderers.
- Rewriting historical sessions that already contain legacy cloned replay messages.

## Tasks

- [x] T1: Remove overflow replay in `compaction.ts`, apply `shrinkLargeToolResults` on overflow summary input, add summary-overflow fallback projection + inbox-aware `hasArrivedUser`, and update `compaction.txt` / `buildSummaryMessage` / `compaction_continue` — acceptance: provider-overflow compaction summarizes the full turn without cloning any user message, falls back to a history-guided projection if the summary call itself overflows, and skips `compaction_continue` when a non-cancelled user arrived mid-compaction (covers: S2.1–S2.4)
- [x] T2: Update overflow compaction tests (`prompt-effect.test.ts`, `turn-queue-admission.test.ts`, `compaction-projection.test.ts`) and add regression tests for summary-overflow fallback, `shrinkLargeToolResults` on overflow summary input, and arrived/cancelled steer handling — acceptance: all new and updated assertions verify zero cloned user bubbles, full-turn summarization, fallback continuity on summary 400, and arrived-steer gating (covers: S2.1–S2.4; depends: T1)
- [x] T3: Run verification suites (`compaction-projection`, `turn-queue-admission`, `message-v2`, `queue-spec-points`, `prompt-effect -t compaction`, `compaction-agent-scope`, `typecheck`, `git diff --check`) — acceptance: all commands pass with 0 failures and 0 type errors (covers: S2.1–S2.4; depends: T1, T2)

## Journey log

- Independent review caught that `history` `operation="around"` strictly requires a `message_id` anchor (and `operation="search"` requires non-empty query tokens). Changed the summary-overflow fallback from a static string to `buildOverflowSummaryFallback({ sessionID, messageID: requestUser.info.id })` so the model can immediately call `history` around the compacted user turn.
- Tightened the non-inbox branch of `hasArrivedUser` to require `message.info.id > msg.id` so a direct-persisted message racing before summary allocation cannot cause `classifyAssistantStep` to exit prematurely on `lastUser.id < summary.id`.
