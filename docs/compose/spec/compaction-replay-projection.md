---
feature: compaction-replay-projection
status: delivered
updated: 2026-11-30
source: https://github.com/XiaomiMiMo/MiMo-Code/pull/2887
---

# Compaction Replay Projection

## Report

**What was built** — Provider-overflow compaction no longer clones the replayed user message's text or media `file` parts into a duplicate persisted `UserMessage` and adds no field to the public `UserMessage` schema. Instead, `CompactionPart.projection` (v1) records `replay_message_id` pointing to the original pre-compaction user message (resolving through any prior `compaction_replay` trigger via `resolveReplaySourceID`). When auto-continuing without an arrived user steer, `SessionCompaction.process` persists a lightweight `synthetic: true, ignored: true` continuation trigger message carrying `metadata: { compaction_replay }` so `runLoop` preserves its monotonic `MessageID` invariants while all clients (TUI / Desktop), title generation, timeline, undo, and transcript export hide it automatically. `MessageV2.filterCompacted` and `compactionProjection` hydrate the replayed turn (preserving text and media `file` parts verbatim for the model) idempotently across `filterCompacted` → `toModelMessages`, or insert it between summary and arrived steer when a real user arrived mid-compaction. Non-replay auto-compaction skips redundant `compaction_continue` when a non-cancelled user arrived mid-compaction (`InboxTable`-aware `hasArrivedUser`). `Session.fork` remaps compaction projection IDs and `metadata.compaction_replay` via `idMap`.

**Verification** — Run in `.worktrees/compaction-replay-projection`:
- `packages/cli`: `bun test test/session/compaction-projection.test.ts test/session/turn-queue-admission.test.ts test/session/message-v2.test.ts test/inbox/queue-spec-points.test.ts --timeout 60000` — PASS (104 pass, 0 fail)
- `packages/cli`: `bun test test/session/prompt-effect.test.ts -t "compaction" --timeout 60000` — PASS (11 pass, 0 fail)
- `packages/cli`: `bun test test/session/compaction-agent-scope.test.ts test/session/fork-queue.test.ts --timeout 60000` — PASS (7 pass, 0 fail)
- `packages/cli`: `bun run typecheck` (`tsgo --noEmit`) — PASS (0 errors)
- `packages/sdk`: `bun run typecheck` (`tsgo --noEmit`) — PASS (0 errors)
- `git diff --check` — PASS
- Independent subagent review (`review-compaction-replay-3`) completed across Spec compliance, Correctness, and Codebase consistency with **0 critical findings** (4 minor non-blocking notes recorded).

## [S1] Problem

When `SessionCompaction.process` runs on `provider-overflow`, it slices the last user turn out of the summarization input and previously cloned that user message — including all text and media `file` parts — into a brand-new persisted `UserMessage` after the compaction summary.

This creates three issues:

1. **Duplicate user bubbles & false `queued` / steer state**: The cloned message carries non-synthetic text and/or `file` parts with no inbox receipt. Clients (Desktop / TUI), title generation, timeline, undo, and transcript export treat it as a new real user message or a queued steer.
2. **Duplicate media persistence**: Large media `file` parts (base64 data URLs for images/PDFs) are persisted and synced twice.
3. **Redundant `compaction_continue` on concurrent steer**: During non-replay auto-compaction, if a real user message arrives while the summary is generating, `compaction.ts` still appends a synthetic `compaction_continue` message after it.

## [S2] Design

Keep persisted session history lossless and free of cloned user messages by projecting the replayed user message through the existing `CompactionPart.projection` mechanism rather than adding a new public field on `UserMessage`.

### [S2.1] Overflow replay candidate selection

Extract `selectOverflowReplay(scoped, parentID)` in `packages/cli/src/session/compaction.ts`:

- Reuse `isBoundaryUser` from `packages/cli/src/session/tail-digest.ts`.
- Define `isSyntheticOnlyUser(message)`: `role === "user"`, `parts.length > 0`, and every part is `{ type: "text", synthetic: true }`.
- Scan backward from `parentID` for the nearest non-boundary user message:
  - If it is `isSyntheticOnlyUser`, skip replay and return `{ messages: scoped }`.
  - If `scoped.slice(0, i)` contains no earlier non-boundary user message, skip replay and return `{ messages: scoped }`.
  - Otherwise return `{ replay: { info, parts }, messages: scoped.slice(0, i) }`.

### [S2.2] Projection-backed replay & arrived-user handling

- Extend `MessageV2.CompactionPart.projection` (v1) with optional `replay_message_id?: MessageID` (and regenerate JS SDK types). Do **not** add any new field to `MessageV2.User`.
- When writing `compactionPart.projection`, set `replay_message_id: replay?.info.id`.
- Compute `hasArrivedUser` over `arrived` (messages added after `snapshotLen`, excluding the compaction summary):
  - Candidate messages must satisfy `role === "user" && !isBoundaryUser(m) && !isSyntheticOnlyUser(m) && !m.info.provenance`.
  - Check `InboxTable` for those message IDs:
    - If inbox rows exist for a message, it counts only when at least one row is not `cancelled` or `rejected` (e.g. `accepted`, `claimed`, `settled`).
    - If no inbox row exists (direct persisted message), it counts only when retained in `tail`.
- On `result === "continue" && input.auto`:
  - **When `replay` is set and `!hasArrivedUser`**: persist a lightweight continuation trigger `UserMessage` with a new ascending `MessageID` (preserving `original.agent`, `original.model`, `original.format`, `original.tools`, `original.task_id`, and `promptConfig`) and a single `TextPart`: `{ type: "text", synthetic: true, ignored: true, metadata: { compaction_replay: replay.info.id }, text: "" }`. Do **not** clone the original text or `file` parts.
  - **When `replay` is set and `hasArrivedUser`**: skip writing the continuation trigger message; the arrived user message drives the next `runLoop` step while projection places the replayed turn between the summary and the arrived turn.
  - **When `!replay` and `!hasArrivedUser`**: keep the existing `experimental.compaction.autocontinue` flow.
  - **When `!replay` and `hasArrivedUser`**: skip injecting `compaction_continue`.

### [S2.3] Context projection hydration (`filterCompacted` & `compactionProjection`)

- In `MessageV2.filterCompacted(msgs)`: when stopping at a compaction boundary whose v1 `projection.replay_message_id` is set, continue scanning the reverse stream until that original message is located (or the stream ends), and pass `[replayed, ...result]` into `compactionProjection`.
- In `compactionProjection(messages)` (must remain idempotent across `filterCompacted` → `toModelMessages`):
  - When the newest v1 boundary specifies `projection.replay_message_id`, look up `replayed` in `messages.slice(0, boundaryIdx)` and extract `replayParts = replayed.parts.filter(p => p.type !== "compaction" && p.type !== "checkpoint")`.
  - If `after` contains a trigger user message carrying a `text` part with `metadata?.compaction_replay === projection.replay_message_id`, hydrate that message in place: keep `trigger.info` (monotonic `MessageID` > summary) and replace the placeholder part with `[...replayParts, ...otherTriggerParts]`.
  - Otherwise (e.g. `hasArrivedUser` skipped creating a trigger), insert `{ info: replayed.info, parts: replayParts }` immediately after `summary` and before `tail` / `after`.
  - Never leak the pre-boundary `replayed` row before `boundary`. If `replayed` is missing, the `synthetic: true, ignored: true` placeholder emits nothing to the model.
- `MessageV2.toModelMessages` sends the hydrated text and media `file` parts verbatim to the model (no `[Attached ...]` substitution), while the compaction summary request itself keeps `stripMedia: true`.

### [S2.4] Session fork ID remapping

In `Session.fork`, when cloning parts with `idMap`:

- Remap `projection.summary_message_id`, `projection.tail_start_id`, `projection.tail_end_id`, and `projection.replay_message_id` on `compaction` parts when present in `idMap`.
- Remap `metadata.compaction_replay` on `text` parts when present in `idMap`.

### [S2.5] Client & historical session compatibility

- `MessageV2.User` stays unchanged; TUI, Desktop, title generation, timeline, undo, and transcript export automatically treat the `synthetic: true, ignored: true` trigger message as hidden internal scaffolding without client changes.
- No SQL migration is required. Historical sessions without `replay_message_id` continue to load and project identically.

## [S3] Out of Scope

- Migrating or rewriting already-persisted cloned replay messages in historical sessions.
- Changing client UI components (TUI / Desktop).
- Dropping multimodal replay on provider-overflow compaction.

## Tasks

- [x] T1: Add `replay_message_id` to `CompactionPart.projection`, hydrate projected replays idempotently in `filterCompacted` / `compactionProjection`, and regenerate JS SDK types — acceptance: `filterCompacted` and `toModelMessages` hydrate both trigger-backed and arrived-steer replays idempotently, preserve media `file` parts verbatim for the model, and `packages/sdk/src/v2/gen/types.gen.ts` matches the schema (covers: S2.2, S2.3, S2.5)
- [x] T2: Update `SessionCompaction.process` with `selectOverflowReplay`, projection-backed replay trigger persistence, and inbox-aware `hasArrivedUser` guard — acceptance: provider-overflow compaction writes `projection.replay_message_id` plus a `synthetic: true, ignored: true` trigger (or no trigger when a non-cancelled user arrived) without duplicating text/file parts; non-replay auto-compaction skips `compaction_continue` when a real user arrived mid-compaction (covers: S2.1, S2.2)
- [x] T3: Remap compaction projection IDs and `compaction_replay` metadata during `Session.fork` — acceptance: forked sessions resolve `projection.replay_message_id` and `compaction_replay` to the forked message IDs and project the replayed message cleanly (covers: S2.4; depends: T1, T2)
- [x] T4: Add and update unit/integration tests and run verification (`compaction-projection.test.ts`, `prompt-effect.test.ts`, `turn-queue-admission.test.ts`, `typecheck`) — acceptance: all targeted tests and `bun run typecheck` pass with coverage for `selectOverflowReplay`, projection hydration + idempotency, wire-level media replay with zero cloned `file` parts in DB, concurrent steer during regular and overflow compaction, cancelled inbox steer, and fork remapping (covers: S2.1–S2.5; depends: T1, T2, T3)

## Journey log

- Idempotency pitfall caught by unit test: when no trigger message is written (arrived-steer case), `filterCompacted` inserts the original `replayed` row between `summary` and `tail_start_id`. On the second `compactionProjection` pass inside `toModelMessages`, `observed.slice(tailStartIdx)` dropped that already-inserted row because `boundaryIdx === 0` left `messages.slice(0, boundaryIdx)` empty. Looking up `replayed` across the full `messages` slice (guarded against duplicating an entry already present in `base`) made both trigger-backed and arrived-steer projections strictly idempotent.
- Nested replay source resolution: `resolveReplaySourceID` walks `metadata.compaction_replay` pointers in raw persisted messages so `projection.replay_message_id` always targets the original message carrying real text and `file` parts rather than a placeholder trigger row.
