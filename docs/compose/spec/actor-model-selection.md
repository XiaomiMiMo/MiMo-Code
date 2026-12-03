---
feature: actor-model-selection
status: delivered
updated: 2026-12-03
source: https://github.com/XiaomiMiMo/MiMo-Code/pull/2895
---

# Actor model selection and resolved model identity

## Report

**What was built** — The Actor introduction is unchanged. Its detailed description explains when to omit or override `model`, when to clarify the provider, and that a configured or listed model can still fail when called. The launch schema describes accepted reference formats. Discovery lists configured models and notes possible call failures in the results. Image guidance tells the caller to use a model or subagent that can interpret images, with OCR for text extraction. SQLite-backed tests verify the existing launch metadata for inherited and group-resolved routes. Desktop integration remains a separate follow-up.

**Verification** — `bun run typecheck` passed across all workspaces and scripts; `git diff --check` passed. The following command passed **172 tests across 10 files** from `packages/cli`:

```sh
bun test --timeout 30000 --reporter=dots \
  test/tool/actor-models.test.ts test/tool/actor-prompt-spawn-first.test.ts \
  test/tool/read-vision-harness.test.ts test/tool/read-media.test.ts test/session/system.test.ts \
  test/tool/actor.test.ts test/tool/actor-subagent-gating.test.ts test/tool/tool-script.test.ts \
  test/cli/tui/actor-tool-state.test.ts test/actor/model-receipt.test.ts
```

The availability-copy amendment also passed `bun test --timeout 30000 --reporter=dots test/tool/actor-models.test.ts test/tool/actor-prompt-spawn-first.test.ts test/tool/actor.test.ts` (39 tests), the workspace typecheck, and `git diff --check`. Independent review approved the feature and the amendment with no critical findings.

## [S1] Problem

The actor tool describes how to override the child's model but not when to do so. Discovery output implies that listed routes are usable, and image guidance encourages an override without asking. Choosing a different provider or account for the same model can use different credentials, quotas, or billing. Desktop currently shows the input override only, which can be absent or a group alias even when the engine selected a concrete route.

## [S2] Design

### S2.1 · Omit the override by default

For model-authored `actor spawn` and `actor run` calls, the detailed Actor description explains model choice once. Leave `model` unset unless the user or the active skill/workflow explicitly requires an override. Omission preserves existing routing: an explicitly configured subagent model takes precedence; otherwise the child uses the parent turn's provider and model. When a specific model is requested but its intended provider is unclear, ask the user before launching; the same model can be billed differently across providers. The description notes that a configured or listed model can still fail when called, so callers see the caveat even if they already have a model ID and skip discovery. The `operation.model` parameter description gives only the accepted reference formats. The general Actor introduction remains unchanged, including when shown in the compact `exec` declaration. This is guidance, not a runtime permission check.

### S2.2 · Discovery is not an availability check

`actor models` lists configured models and can filter to models with image input. Its schema describes discovery; the nonempty results say that access, credentials, or quota can still cause a call to fail. When the current model cannot interpret images, the system guidance and the read failure lead with the next step: switch to a model with image input or delegate to a vision-capable subagent. Point to `actor models --vision` for candidates and offer OCR for text-only extraction. Keep model-override policy in the actor launch guidance (S2.1); the vision hints do not select a provider/model. No provider probing, retry policy, or routing behavior changes.

### S2.3 · Reuse the persisted launch metadata

A created `spawn`/`run` actor's tool receipt already carries its identity (`sessionId`, `actorId`) and the resolved launch route (`model: { providerID, modelID }`) in tool-state metadata, regardless of whether the input contains a model. The receipt is published on readiness and is stored in the parent tool part; when called through `exec`, it lives in the nested actor tool-state metadata. A Desktop follow-up can use this structured pair in live and historical tool data, rendering the full ID as `${providerID}/${modelID}` (keep any slashes inside `modelID`). When the resolved pair is missing or incomplete, it can keep today's explicit-argument fallback without inferring an ID from the current session or config. The pair identifies the route selected at launch, not guaranteed provider availability, successful execution, or subsequent actor turns. No additional stored field or registry column is needed.

## [S3] Out of Scope

- Changes to MiMo Desktop, its engine pin, or its display requirements; handle those in a separate follow-up.
- Changes to model selection precedence, runtime authorization, or the model-group resolver.
- SQLite/SDK schema changes, historical backfill, APIs for actors not created through this tool, and tracking the model for subsequent turns.

## Tasks
- [x] T1: Keep model-selection guidance in the detailed Actor description — acceptance: the original opening sentence and default examples are unchanged, the description covers omission, provider choice, and possible call failure without discovery, and both launch schemas describe only the accepted model reference formats (covers: S2.1).
- [x] T2: Align the `models` discovery surface and vision hints — acceptance: the action schema describes what it lists; results warn that calls can fail; vision guidance leads with a capable model or subagent and keeps provider selection separate. Vision filtering/order remain unchanged (covers: S2.2).
- [x] T3: Pin the current resolved model contract with regression coverage — acceptance: a recorded actor launch with omitted `model` exposes the parent's provider/model pair, and an explicit group exposes the resolved pair instead of the alias; the inputs stay unchanged and the receipt is available from persisted tool data (covers: S2.3).

## Journey log

- The compact `exec` declaration shows the generic introduction; the full description remains available through the `ALL_TOOLS` catalog. Model-selection guidance stays in the detailed description rather than being copied into the introduction, parameter schema, or error hints.
- An explicit vision preference can point at a text-only model. Read failures now direct the model to the existing capability-filtered discovery action instead of naming a preferred route. The configuration schema still describes automatic selection for `vision_model`; the CLI guidance no longer consults that setting. Updating the configuration contract and generated schema is separate from this tool-guidance change.
