---
feature: session-tps-ttft
status: delivered
updated: 2026-12-18
source: https://github.com/XiaomiMiMo/MiMo-Code/pull/2922
---

# Real Session TPS, TTFT Separation, and UTF-8 Token Estimation

## Report

**What was built** — Separated authoritative per-step TTFT (`ttftMs`) and decode duration (`decodeMs`) directly around `doStream()` in `LLM.run` (before local tool execution and permission waits), persisted `StepTiming` onto `MessageV2.Assistant` and `MessageV2.StepFinishPart` (with regenerated `@mimo-ai/sdk` v2 types), propagated winning-candidate timing through `MaxMode`, and updated `Metrics.ModelCall` to report true TTFT and tool-free model latency. Replaced the TUI sidebar's polling/estimated streaming TPS and single-step `completed - created` readout with whole-conversation real TPS and average TTFT (`sessionSpeedStats`, e.g. `42 t/s · 0.8s TTFT`) that stays stable while a new step streams. Updated `Token.estimate()` to use UTF-8 byte length `/ 4` (`Buffer.byteLength(input, "utf8") / 4`) and aligned `checkpoint.ts`'s verbatim user-message truncation to slice by UTF-8 byte budget without splitting surrogate pairs.

**Verification** —
- `bun run typecheck` (worktree root): PASS (`shared`, `plugin`, `sdk`, `cli`, `tsconfig.scripts.json`)
- `bun x oxlint packages/cli/test/session/step-timing.test.ts packages/cli/test/session/checkpoint-truncate-cjk.test.ts packages/cli/src/util/token.ts packages/cli/src/cli/cmd/tui/feature-plugins/sidebar/tps.ts packages/cli/src/cli/cmd/tui/feature-plugins/sidebar/context.tsx`: PASS (0 warnings, 0 errors)
- `bun test test/util/token.test.ts test/session/checkpoint-truncate-cjk.test.ts test/session/checkpoint-boundary.test.ts test/session/checkpoint-validator.test.ts test/session/step-timing.test.ts test/cli/tui/sidebar-tps.test.ts test/cli/tui/sidebar-context.test.tsx` (packages/cli): PASS (63 pass, 0 fail)
- `bun test test/session/llm.test.ts` (packages/cli): PASS (29 pass, 0 fail)
- `bun test test/cli/tui/ test/session/processor-effect.test.ts test/session/max-mode-econnreset.test.ts test/session/max-mode-retry-status-ephemeral.test.ts` (packages/cli): PASS (337 pass, 2 skip, 0 fail across 47 files)
- Independent review & re-review: APPROVE (0 critical, 0 minor).

## [S1] Problem

Three defects make token speed and token estimation unreliable today:

1. **Estimated streaming TPS & single-step idle TPS** (`packages/cli/src/cli/cmd/tui/feature-plugins/sidebar/tps.ts`, `context.tsx`):
   - While an assistant step is streaming, the sidebar polls every second, estimates output tokens from accumulated text/reasoning parts, and divides by `Date.now() - message.time.created`. That produces a noisy, inaccurate estimate that mixes in request setup, retries, and TTFT, and ignores tool-call argument tokens.
   - When idle, the sidebar only inspects the *last* completed assistant message and computes `(output + reasoning) / (time.completed - time.created)`. Because `time.created` is stamped before prompt/tool preparation and `time.completed` is stamped in `cleanup()` *after* local tool execution, permission prompts, and snapshot capture, any tool call or wait collapses the reported speed (e.g. a 1s generation followed by a 59s tool run displays `~2 t/s`).
2. **TTFT and decode timing are not separated or accurately bounded** (`packages/cli/src/session/llm.ts`, `processor.ts`):
   - `SessionProcessor` currently records `stepStartedAt` on the AI SDK `start-step` event, which is only emitted once the *first stream chunk* arrives — after TTFT has already elapsed.
   - `finish-step` is emitted only after `runToolsTransformation` finishes local tool executions, so neither `ttft_ms` nor decode duration is accurately measured or persisted on session messages/parts.
3. **Char-based token estimation underestimates multi-byte text** (`packages/cli/src/util/token.ts`):
   - `Token.estimate()` currently computes `Math.round(input.length / 4)` using UTF-16 code-unit length. For English/ASCII (1 byte/char) this is ~4 chars/token, but for Chinese and other CJK text (3 UTF-8 bytes/char) it underestimates by ~3×. Using UTF-8 byte length divided by `4` yields ~0.25 tokens/char for English and ~0.75 tokens/char for CJK, staying close to modern tokenizers across Chinese, English, and multilingual reasoning traces with a single constant (`4`).

## [S2] Design

### [S2.1] UTF-8 byte-based token estimation

In `packages/cli/src/util/token.ts`:

- Replace `CHARS_PER_TOKEN` / `.length` with `BYTES_PER_TOKEN = 4` and UTF-8 byte counting:
  ```ts
  const BYTES_PER_TOKEN = 4

  export function estimate(input: string) {
    if (!input) return 0
    return Math.max(0, Math.round(Buffer.byteLength(input, "utf8") / BYTES_PER_TOKEN))
  }
  ```
- `Buffer.byteLength(input, "utf8")` runs natively with zero buffer allocation in both Bun and plain Node (compatible with `src/node.ts`).
- Empty or falsy input returns `0`; pure ASCII results remain identical to the previous formula; CJK characters (3 UTF-8 bytes each) estimate at `3/4` tokens per character.

### [S2.2] Authoritative stream timing capture (`ttftMs` and `decodeMs`)

Define a stream timing contract in `packages/cli/src/session/llm.ts`:

```ts
export interface StreamTiming {
  /** Epoch ms immediately before `doStream()` is invoked for the attempt. */
  requestStartedAt: number
  /** Epoch ms of the first non-empty token delta in the provider stream, if observed. */
  firstTokenAt?: number
  /** Epoch ms when the provider stream emits its `finish` chunk (before local tool execution). */
  streamFinishedAt: number
}
```

Add an optional callback `onTiming?: (timing: StreamTiming) => void` to `LLM.StreamInput`:

- Inside `LLM.run`'s `wrapLanguageModel` `wrapStream` middleware (which wraps `language.doStream()` directly, *below* AI SDK's `runToolsTransformation`):
  1. Capture `requestStartedAt = Date.now()` immediately before invoking `doStream()`.
  2. Inside the stream `pull()` loop, capture `firstTokenAt = Date.now()` once per attempt on the first non-empty token chunk:
     - `text-delta` with `delta.length > 0`
     - `reasoning-delta` with `delta.length > 0`
     - `tool-input-start` with `toolName.length > 0`
     - `tool-input-delta` with `delta.length > 0`
     - `tool-call` (fallback for adapters that emit a non-streamed tool call directly without `tool-input-*`)
  3. When `next.value.type === "finish"` arrives from the provider stream, capture `streamFinishedAt = Date.now()` and invoke `input.onTiming?.({ requestStartedAt, firstTokenAt, streamFinishedAt })`.
- Because each HTTP attempt runs its own `wrapStream` closure, request-phase and stream-phase retries start fresh; failed attempts never leak timing into the winning attempt.
- Because `finish` on the underlying language model stream arrives as soon as the model completes output generation — *before* `runToolsTransformation` awaits local tool execution or permission prompts — `streamFinishedAt - firstTokenAt` measures pure decode wall time.

In `packages/cli/src/session/processor.ts`:

- Store `stepTiming: LLM.StreamTiming | undefined` in `ProcessorContext`, cleared at the start of every stream attempt and inside `resetStep`.
- Pass `onTiming: (timing) => { ctx.stepTiming = timing }` to `llm.stream(...)`.
- At `finish-step`, derive step timing from `ctx.stepTiming` (omitting missing or `<= 0` spans so zero is explicitly treated as unavailable):
  ```ts
  const rawTtft =
    !incomplete && timing?.firstTokenAt !== undefined ? timing.firstTokenAt - timing.requestStartedAt : undefined
  const rawDecode =
    !incomplete && timing?.firstTokenAt !== undefined ? timing.streamFinishedAt - timing.firstTokenAt : undefined
  const ttftMs = rawTtft !== undefined && rawTtft > 0 ? rawTtft : undefined
  const decodeMs = rawDecode !== undefined && rawDecode > 0 ? rawDecode : undefined
  const stepTiming =
    ttftMs !== undefined || decodeMs !== undefined
      ? { ...(ttftMs !== undefined ? { ttftMs } : {}), ...(decodeMs !== undefined ? { decodeMs } : {}) }
      : undefined
  ```
- Persist `stepTiming` onto both `ctx.assistantMessage.timing` and the emitted `step-finish` part (when defined); clear `ctx.assistantMessage.timing = undefined` in `resetStep`.
- Update `Metrics.ModelCall` publication in `finish-step`:
  - `ttft_ms`: use `ttftMs` (falling back to the legacy `firstTokenAt - stepStartedAt` only if `ctx.stepTiming` is absent, e.g. a synthetic stream in tests).
  - `latency_ms`: when `ctx.stepTiming` is present, use `Math.max(0, ctx.stepTiming.streamFinishedAt - ctx.stepTiming.requestStartedAt)` so model latency is no longer inflated by local tool execution.
- In `packages/cli/src/session/max-mode.ts` and `Processor.ReplayInput`:
  - Capture `onTiming` during each candidate's `llm.stream(...)` call and pass the winning candidate's `timing` into `handle.replay({ ..., timing: winner.timing })`, so max-mode steps record the winner's real `ttftMs` and `decodeMs`.

### [S2.3] Persisted schema and SDK types

In `packages/cli/src/session/message-v2.ts`:

- Add:
  ```ts
  export const StepTiming = z.object({
    ttftMs: z.number().nonnegative().optional(),
    decodeMs: z.number().nonnegative().optional(),
  })
  export type StepTiming = z.infer<typeof StepTiming>
  ```
- Add optional `timing: StepTiming.optional()` to both `MessageV2.Assistant` and `MessageV2.StepFinishPart`.
- Because `message.data` and `part.data` are JSON columns in SQLite, this change is backwards-compatible and requires no database migration.
- Regenerate the JS SDK (`./packages/sdk/script/build.ts`) so `@mimo-ai/sdk/v2` `AssistantMessage` and `StepFinishPart` expose `timing?: { ttftMs?: number; decodeMs?: number }`.

### [S2.4] Whole-conversation aggregation & formatting

In `packages/cli/src/cli/cmd/tui/feature-plugins/sidebar/tps.ts`:

- Remove `streamingTPS` and single-message `completedTPS`; replace with pure whole-conversation aggregation:
  ```ts
  export interface SessionSpeedStats {
    ttftMs: number
    ttftSteps: number
    decodeMs: number
    decodeTokens: number
    avgTtftMs: number | null
    tps: number | null
  }

  export function sessionSpeedStats(messages: readonly Message[]): SessionSpeedStats
  ```
- Aggregation rules over `messages`:
  - Only include `role === "assistant"` messages that are completed (`time.completed !== undefined`) and have no error (`!error`) and carry a `timing` object.
  - **TTFT**: if `timing.ttftMs` is a finite number `> 0`, accumulate `ttftMs += timing.ttftMs` and `ttftSteps += 1` (missing or `<= 0` is treated as unavailable).
  - **Decode / TPS**: let `outputTokens = tokens.output + tokens.reasoning`. Only when `outputTokens` is finite and `> 0`, and `timing.decodeMs` is a finite number `> 0`, accumulate `decodeMs += timing.decodeMs` and `decodeTokens += outputTokens` (missing or `<= 0` is treated as unavailable).
  - `avgTtftMs = ttftSteps > 0 ? ttftMs / ttftSteps : null`.
  - `tps = decodeTokens > 0 && decodeMs / 1000 >= 0.001 ? decodeTokens / (decodeMs / 1000) : null`.
  - Messages without `timing` (in-flight messages, aborted/errored messages, or legacy messages persisted prior to this change) are skipped without falling back to `completed - created`.
- Formatting functions:
  - `formatTPS(tps: number | null): string | null`: `null`, non-finite, or `<= 0` → `null`, `< 1` → `"<1 t/s"`, otherwise `` `${Math.round(tps)} t/s` ``.
  - `formatTTFT(ms: number | null): string | null`:
    - `null`, non-finite, or `<= 0` → `null`
    - `< 100` → `` `${Math.round(ms)}ms TTFT` ``
    - `< 60_000` → `` `${(ms / 1000).toFixed(1)}s TTFT` ``
    - `>= 60_000` → `` `${Math.floor(Math.round(ms / 1000) / 60)}m${Math.round(ms / 1000) % 60}s TTFT` ``
  - `formatSessionSpeed(stats: SessionSpeedStats): string | null`:
    - Joins non-null `[formatTPS(stats.tps), formatTTFT(stats.avgTtftMs)]` with `" · "` (e.g. `"42 t/s · 0.8s TTFT"`), returning `null` if both are `null`.

### [S2.5] TUI sidebar rendering

In `packages/cli/src/cli/cmd/tui/feature-plugins/sidebar/context.tsx`:

- Remove the `tick` signal, `REFRESH_MS` interval effect, and streaming text estimation branch.
- Derive `speedLabel = createMemo(() => formatSessionSpeed(sessionSpeedStats(msg())))`.
- Render `<Show when={speedLabel()}>{(label) => <text fg={theme().textMuted}>{label()}</text>}</Show>` in the Context block.
- Behavior during streaming:
  - Before the first completed timed step in a session, nothing is shown (no fake estimate).
  - Once one or more timed steps have completed, streaming a subsequent step continues displaying the settled conversation-wide TPS and avg TTFT, updating cleanly when the new step completes with real provider usage and timing.

## [S3] Out of Scope

- Changing `cli stats` (`packages/cli/src/cli/cmd/stats.ts`) aggregate command output or adding new CLI flags.
- Backfilling `timing` for historical sessions already persisted in SQLite.
- Changing transcript per-message total turn duration (`msg.time.completed - user.time.created`) in the session transcript footer.
- Adding new SQLite tables or migrations.

## Tasks

- [x] T1: Switch `Token.estimate()` to UTF-8 bytes / 4 and add unit tests covering ASCII, CJK, mixed text, and empty input — acceptance: `Token.estimate("abcd") === 1`, `Token.estimate("你好世界") === 3` (12 UTF-8 bytes / 4), `Token.estimate("") === 0`, and existing token/overflow tests pass (covers: S2.1)
- [x] T2: Add `StepTiming` schema to `MessageV2.Assistant` and `MessageV2.StepFinishPart`, and regenerate `@mimo-ai/sdk` — acceptance: `MessageV2.Assistant` and `MessageV2.StepFinishPart` accept optional `timing: { ttftMs?, decodeMs? }`, and `./packages/sdk/script/build.ts` cleanly updates generated SDK types with `timing` (covers: S2.3)
- [x] T3: Capture authoritative `requestStartedAt`, `firstTokenAt`, and `streamFinishedAt` in `LLM.run` (`wrapStream`) and propagate `ttftMs` / `decodeMs` through `SessionProcessor` (including retries, `Metrics.ModelCall`, and `MaxMode` replay) — acceptance: live/scripted stream tests verify TTFT measures request-start to first non-empty delta (`text-delta`, `reasoning-delta`, `tool-input-start`, `tool-input-delta`), `decodeMs` excludes TTFT and excludes local tool execution time, retries do not leak failed-attempt timing, and `assistant.timing` & `step-finish.timing` persist accurately (covers: S2.2; depends: T2)
- [x] T4: Implement whole-conversation `sessionSpeedStats` + `formatTPS` / `formatTTFT` / `formatSessionSpeed` and update TUI `ContextSidebar` to render whole-session real TPS & avg TTFT without streaming estimation — acceptance: unit tests cover multi-step aggregation, TTFT-only steps, error/in-flight/legacy exclusion, and formatting; `ContextSidebar` renders settled conversation speed + avg TTFT without any interval timer or streaming estimate; `bun run typecheck` and targeted `bun test` suites pass (covers: S2.4, S2.5; depends: T2, T3)

## Journey log
1. Independent review caught a regression in `packages/cli/src/session/checkpoint.ts:truncateVerbatimUserMsg`: it checked `Token.estimate(text) <= capTokens` but sliced `head`/`tail` using UTF-16 code units (`capTokens * 0.6 * 4`), causing long CJK/emoji user prompts to exceed the cap and emit negative elided token counts once `Token.estimate()` switched to UTF-8 bytes / 4. Fixed by slicing prefix/suffix strictly by UTF-8 byte budget without splitting surrogate pairs, with regression coverage in `test/session/checkpoint-truncate-cjk.test.ts`.
2. Gated persisted `StepTiming` on `!isStreamIncomplete(...)` and cleared `assistantMessage.timing` in `shouldAutoResumeAfterTools` so disconnect/timeout-aborted streams cannot record inflated decode timings.
