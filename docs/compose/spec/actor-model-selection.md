---
feature: actor-model-selection
status: delivered
updated: 2026-12-03
source: https://github.com/XiaomiMiMo/MiMo-Code/pull/2895
---

# Actor model selection and resolved model identity

## Report

**What was built** — The direct Actor tool and its `exec` declaration tell the model to omit model overrides by default. Explicit overrides require a user or active skill/workflow request; an unclear provider calls for clarification rather than a billing guess. Discovery reports configured candidates without promising availability, and image guidance does not choose a route. SQLite-backed tests verify the existing launch metadata for inherited and group-resolved routes. Desktop integration remains a separate follow-up.

**Verification** — `bun ci` succeeded without lockfile changes. `bun run typecheck` passed across all workspaces and scripts; `git diff --check` passed. The following command passed **173 tests across 10 files** from `packages/cli`:

```sh
bun test --timeout 30000 \
  test/tool/actor-models.test.ts test/tool/actor-prompt-spawn-first.test.ts \
  test/tool/read-vision-harness.test.ts test/tool/read-media.test.ts test/session/system.test.ts \
  test/tool/actor.test.ts test/tool/actor-subagent-gating.test.ts test/tool/tool-script.test.ts \
  test/cli/tui/actor-tool-state.test.ts test/actor/model-receipt.test.ts
```

Independent re-review approved all three acceptance criteria with no critical findings.

## [S1] Problem

The actor tool describes how to override the child's model but not when to do so. Discovery output implies that listed routes are usable, and image guidance encourages an override without asking. Choosing a different provider or account for the same model can use different credentials, quotas, or billing. Desktop currently shows the input override only, which can be absent or a group alias even when the engine selected a concrete route.

## [S2] Design

### S2.1 · Omit the override by default

For model-authored `actor spawn` and `actor run` calls, the tool description and the optional `operation.model` field both say to omit the field unless the user or the active skill/workflow explicitly requires an override. Omission preserves existing routing: an explicitly configured subagent model takes precedence; otherwise the child uses the parent turn's provider and model. Do not pass the parent's ID explicitly to obtain inheritance. When a specific model is requested but its intended provider is unclear, ask the user before spawning rather than guessing or switching providers; the same model can be billed differently across providers. An explicitly requested configured model group is still supported as a group. This is guidance, not a runtime permission check.

### S2.2 · Discovery is not an availability check

`actor models` (including the vision filter) lists configured catalog candidates, not routes verified for the user's credentials, access, or quota. The model-facing schema and nonempty list output say that a listed route can still fail when called. Discovery does not authorize a model override. The dynamic vision system guidance and unsupported image-read response must not prescribe a model override just because the parent lacks vision. They still give useful alternatives: request the user's choice or an appropriate model, and suggest OCR where applicable. No provider probing, retry policy, or routing behavior changes.

### S2.3 · Reuse the persisted launch metadata

A created `spawn`/`run` actor's tool receipt already carries its identity (`sessionId`, `actorId`) and the resolved launch route (`model: { providerID, modelID }`) in tool-state metadata, regardless of whether the input contains a model. The receipt is published on readiness and is stored in the parent tool part; when called through `exec`, it lives in the nested actor tool-state metadata. A Desktop follow-up can use this structured pair in live and historical tool data, rendering the full ID as `${providerID}/${modelID}` (keep any slashes inside `modelID`). When the resolved pair is missing or incomplete, it can keep today's explicit-argument fallback without inferring an ID from the current session or config. The pair identifies the route selected at launch, not guaranteed provider availability, successful execution, or subsequent actor turns. No additional stored field or registry column is needed.

## [S3] Out of Scope

- Changes to MiMo Desktop, its engine pin, or its display requirements; handle those in a separate follow-up.
- Changes to model selection precedence, runtime authorization, or the model-group resolver.
- SQLite/SDK schema changes, historical backfill, APIs for actors not created through this tool, and tracking the model for subsequent turns.

## Tasks
- [x] T1: Clarify the default and the exception in the actor description and both launch schemas — acceptance: default examples and instructions leave `model` absent; both schemas teach explicit user/workflow consent and ask-before-selecting when the provider is unclear, with the billing reason (covers: S2.1).
- [x] T2: Align the `models` discovery surface and vision hints — acceptance: model results explicitly disclaim runtime availability, vision guidance does not suggest guessing or auto-selecting an override, and vision filtering/order remain unchanged (covers: S2.2).
- [x] T3: Pin the current resolved model contract with regression coverage — acceptance: a recorded actor launch with omitted `model` exposes the parent's provider/model pair, and an explicit group exposes the resolved pair instead of the alias; the inputs stay unchanged and the receipt is available from persisted tool data (covers: S2.3).

## Journey log

- The `exec` tool exposes `actor` through a declaration that keeps only the first 200 characters of the description's first line and omits member descriptions. Keep the model-selection guidance in that short summary as well as the direct tool schema, and test the rendered declaration.
- An explicit vision preference can point at a text-only model. Read failures now direct the model to the existing capability-filtered discovery action instead of naming a preferred route. The configuration schema still describes automatic selection for `vision_model`; the CLI guidance no longer consults that setting. Updating the configuration contract and generated schema is separate from this tool-guidance change.
