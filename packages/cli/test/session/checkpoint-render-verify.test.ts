// Live verification scratch — prints a fully-populated rebuild context for
// human inspection. Not a CI-required test (tagged "verify" so it can be
// skipped); kept under test/ so it shares the existing fixture infra.
//
// Run with: bun test test/session/checkpoint-render-verify.test.ts
import { afterEach, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import * as fs from "fs/promises"
import path from "path"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import { Memory } from "../../src/memory"
import { Session } from "../../src/session"
import { SessionCheckpoint } from "../../src/session/checkpoint"
import { TaskRegistry } from "../../src/task/registry"
import { ActorRegistry } from "../../src/actor/registry"
import { Instance } from "../../src/project/instance"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await Instance.disposeAll()
})

const it = testEffect(
  Layer.mergeAll(
    CrossSpawnSpawner.defaultLayer,
    Bus.defaultLayer,
    Config.defaultLayer,
    Memory.defaultLayer,
    Session.defaultLayer,
    TaskRegistry.defaultLayer,
    ActorRegistry.defaultLayer,
    SessionCheckpoint.defaultLayer,
  ),
)

describe("v5 verify (visual)", () => {
  it.live("prints fully populated rebuild context and on-disk tree", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const reg = yield* TaskRegistry.Service
        const actorReg = yield* ActorRegistry.Service
        const memory = yield* Memory.Service

        const sess = yield* session.create({ title: "v3 visual verify" })

        // Top-level tasks + sub-tasks
        const t1 = yield* reg.create({ session_id: sess.id, summary: "Implement memory v3" })
        const t2 = yield* reg.create({
          session_id: sess.id,
          parent_id: t1.id,
          summary: "Phase 4 wiring",
        })
        const t3 = yield* reg.create({
          session_id: sess.id,
          parent_id: t1.id,
          summary: "Phase 5 verification",
        })
        const t4 = yield* reg.create({
          session_id: sess.id,
          summary: "Unrelated user request",
        })

        // Background subagent actor under the parent session, mirroring v6
        // model-spawned subagents: shared sessionID, actor_id = "<type>-<n>".
        yield* actorReg.register({
          sessionID: sess.id,
          actorID: "explorer-1",
          mode: "subagent",
          agent: "explorer",
          description: "explore memory layout",
          contextMode: "none",
          background: true,
          lifecycle: "ephemeral",
        })
        yield* actorReg.updateStatus(sess.id, "explorer-1", { status: "running" })

        // Seed v5 single-file checkpoint artifacts on disk. Focus is on t2
        // (started last), so seed progress.md under t2's task dir.
        const root = yield* memory.root()
        const sessDir = path.join(root, "sessions", sess.id)
        const taskDir = path.join(root, "sessions", sess.id, "tasks", t2.id)
        const projDir = path.join(root, "projects", Instance.project.id)

        yield* Effect.promise(async () => {
          await fs.mkdir(sessDir, { recursive: true })
          await fs.mkdir(taskDir, { recursive: true })
          await fs.mkdir(projDir, { recursive: true })

          await fs.writeFile(
            path.join(projDir, "MEMORY.md"),
            `# Project memory
Updated: 2026-05-15T10:00:00Z (ckpt #1)

## User preferences
- Always use Bun, never npm
- Prefer functional style with type guards

## User constraints
- Don't touch packages/migration

## Project context emphasized by user
- Memory v5 hard cutover, no v4 fallback
`,
          )

          await fs.writeFile(
            path.join(sessDir, "checkpoint.md"),
            `Topic: Memory v5 phase 4 wiring complete

### Execution context
- Skill: superpowers:executing-plans, phase 5 of 6
- Identifier: phase-5-live-verification
- Position: running synthetic checks

### Live resources

**Computation**
- Subagent ids: act_42 agent=explorer status=running — exploring memory layout

**External connections / locks**
(none)

**Temporary artifacts**
- Git worktree: /root/projects/.vibe-board-workspaces/b88f-memory branch=vb/b88f-memory

### Session metadata
Branch: vb/b88f-memory; uncommitted: 0

### Discovered

- Drizzle's sqliteTable accepts no-arg column constructors when field name matches
  Why: removes redundant column-name strings
  How to apply: use \`text().notNull()\` not \`text("col_name").notNull()\`
- TaskRegistry auto-clears focus on done; assigns sensible parent/sibling
- ActorRegistry.complete calls completion hook before status update

### Dead ends

- Tried storing checkpoint index alongside session.json → ambiguous ownership
  → moved to <data>/memory/sessions/<sid>/_meta.json
`,
          )
          await fs.writeFile(
            path.join(taskDir, "progress.md"),
            `## ckpt #1 — 2026-05-15T10:00:00Z

Phase 1-4 complete: SQL schemas, registries wired, checkpoint orchestrator
updated to dispatch the writer subagent.

Next: implement renderRebuildContext 9-section render in src/session/checkpoint.ts
`,
          )
        })

        // Render rebuild context.
        const { text: out } = yield* cp.renderRebuildContext(sess.id)

        // Visual dump.
        console.log("\n=========== ON-DISK LAYOUT ===========")
        const tree = async (dir: string, prefix = ""): Promise<void> => {
          const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
          entries.sort((a, b) => a.name.localeCompare(b.name))
          for (const e of entries) {
            const full = path.join(dir, e.name)
            if (e.isDirectory()) {
              console.log(prefix + "[" + e.name + "/]")
              await tree(full, prefix + "  ")
            } else {
              const stat = await fs.stat(full)
              console.log(prefix + e.name + "  (" + stat.size + "B)")
            }
          }
        }
        yield* Effect.promise(() => tree(root))

        console.log("\n=========== REBUILD CONTEXT ===========")
        console.log(out)

        console.log("\n=========== MEMORY.SEARCH('Bun') ===========")
        const hits = yield* memory.search({ query: "Bun" })
        console.log(JSON.stringify(hits, null, 2))

        console.log("\n=========== MEMORY.SEARCH('focus') ===========")
        const hits2 = yield* memory.search({ query: "focus" })
        console.log(JSON.stringify(hits2, null, 2))

        // Sanity assertions on render.
        expect(out).not.toContain("<system-reminder>")
        expect(out).toContain("# Project durable knowledge")
        expect(out).toContain("Always use Bun")
        expect(out).toContain("Tasks ledger")
        expect(out).toContain(t1.id)
        expect(out).toContain(t2.id)
        expect(out).toContain(t4.id)
        expect(out).toContain("# Session checkpoint")
        expect(out).toContain("Active actors")
        expect(out).toContain("agent=explorer")
        expect(out).toContain("Drizzle's sqliteTable")
      }),
    ),
  )

  it.live("renderRebuildContext appends seam framing", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const memory = yield* Memory.Service

        const sess = yield* session.create({ title: "seam framing test" })

        // Seed at least one checkpoint artifact so renderRebuildContext has
        // content to emit before the framing.
        const root = yield* memory.root()
        const sessDir = path.join(root, "sessions", sess.id)

        yield* Effect.promise(async () => {
          await fs.mkdir(sessDir, { recursive: true })
          await fs.writeFile(
            path.join(sessDir, "checkpoint.md"),
            `Topic: Seam framing fixture\n\n### Execution context\n- minimal seed\n`,
          )
        })

        const { text: out } = yield* cp.renderRebuildContext(sess.id)

        expect(out).toContain("This session is continued from a checkpoint")
        expect(out).toContain("Do not recap this dump")
      }),
    ),
  )

  it.live("renderRebuildContext appends autonomous addendum when lastMessageInfo is assistant/tool-calls", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const memory = yield* Memory.Service

        const sess = yield* session.create({ title: "autonomous addendum tool-calls" })

        const root = yield* memory.root()
        const sessDir = path.join(root, "sessions", sess.id)

        yield* Effect.promise(async () => {
          await fs.mkdir(sessDir, { recursive: true })
          await fs.writeFile(
            path.join(sessDir, "checkpoint.md"),
            `Topic: Autonomous addendum fixture\n\n### Execution context\n- minimal seed\n`,
          )
        })

        const { text: out } = yield* cp.renderRebuildContext(sess.id, { lastMessageInfo: { role: "assistant", finish: "tool-calls" } })

        expect(out).toContain("autonomous task")
        expect(out).toContain("Continue the work loop")
        expect(out).toContain("re-run a call when you need its output")
      }),
    ),
  )

  it.live("renderRebuildContext omits autonomous addendum when lastMessageInfo is assistant/stop", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const memory = yield* Memory.Service

        const sess = yield* session.create({ title: "autonomous addendum stop" })

        const root = yield* memory.root()
        const sessDir = path.join(root, "sessions", sess.id)

        yield* Effect.promise(async () => {
          await fs.mkdir(sessDir, { recursive: true })
          await fs.writeFile(
            path.join(sessDir, "checkpoint.md"),
            `Topic: Autonomous addendum fixture\n\n### Execution context\n- minimal seed\n`,
          )
        })

        const { text: out } = yield* cp.renderRebuildContext(sess.id, { lastMessageInfo: { role: "assistant", finish: "stop" } })

        expect(out).not.toContain("autonomous task")
      }),
    ),
  )

  it.live("renderRebuildContext omits autonomous addendum when opts undefined", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const memory = yield* Memory.Service

        const sess = yield* session.create({ title: "autonomous addendum undefined" })

        const root = yield* memory.root()
        const sessDir = path.join(root, "sessions", sess.id)

        yield* Effect.promise(async () => {
          await fs.mkdir(sessDir, { recursive: true })
          await fs.writeFile(
            path.join(sessDir, "checkpoint.md"),
            `Topic: Autonomous addendum fixture\n\n### Execution context\n- minimal seed\n`,
          )
        })

        const { text: out } = yield* cp.renderRebuildContext(sess.id)

        expect(out).not.toContain("autonomous task")
      }),
    ),
  )

  it.live("rebuild context does NOT contain Active recall protocol (F4b)", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const memory = yield* Memory.Service

        const sess = yield* session.create({ title: "f4b sess" })

        // Seed a checkpoint so renderRebuildContext produces non-empty output;
        // otherwise it bails early and the assertion is vacuously true. With
        // content present, the buggy state would emit the wrapping
        // <system-reminder> block; F4b removes it.
        const root = yield* memory.root()
        const sessDir = path.join(root, "sessions", sess.id)
        yield* Effect.promise(async () => {
          await fs.mkdir(sessDir, { recursive: true })
          await fs.writeFile(
            path.join(sessDir, "checkpoint.md"),
            `Topic: F4b removal fixture\n\n### Execution context\n- minimal seed\n`,
          )
        })

        const { text: out } = yield* cp.renderRebuildContext(sess.id)

        expect(out.length).toBeGreaterThan(0)
        expect(out).not.toContain("Active recall protocol")
        expect(out).not.toContain("Facts below come from session memory")
      }),
    ),
  )

  it.live("rebuild context emits F17 'already loaded' header", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const memory = yield* Memory.Service

        const sess = yield* session.create({ title: "f17 sess" })

        // Seed minimal checkpoint so renderRebuildContext doesn't early-bail.
        const root = yield* memory.root()
        const sessDir = path.join(root, "sessions", sess.id)
        yield* Effect.promise(async () => {
          await fs.mkdir(sessDir, { recursive: true })
          await Bun.write(
            path.join(sessDir, "checkpoint.md"),
            "# Session checkpoint\n\n## §1 Active intent\n\ntest seeded\n",
          )
        })

        const { text: out } = yield* cp.renderRebuildContext(sess.id)

        expect(out).toContain("sections below are auto-loaded session context already in this message")
        expect(out).toContain("File:")
        expect(out).toContain("checkpoint.md")
        expect(out).not.toContain("`grep` tool")
      }),
    ),
  )

  it.live("file-backed section keeps one root: all top-level H1s stripped, fences untouched", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const memory = yield* Memory.Service

        const sess = yield* session.create({ title: "h1 sess" })
        const root = yield* memory.root()
        const sessDir = path.join(root, "sessions", sess.id)
        yield* Effect.promise(async () => {
          await fs.mkdir(sessDir, { recursive: true })
          await Bun.write(
            path.join(sessDir, "checkpoint.md"),
            [
              "# Session checkpoint",
              "",
              "## §1 Active intent",
              "",
              "body",
              "",
              "# Another root the writer may emit",
              "",
              "## nested under another root",
              "",
              "```",
              "# not a heading",
              "```",
              "",
            ].join("\n"),
          )
        })

        const { text: out } = yield* cp.renderRebuildContext(sess.id)
        const section = out.slice(out.indexOf("# Session checkpoint"))
        expect(section).toContain("# Session checkpoint")
        expect(section).not.toContain("# Another root the writer may emit")
        expect(section).toContain("# not a heading")
        expect(section).toContain("## nested under another root")
        expect(section.match(/^# Session checkpoint$/m)?.length).toBe(1)
      }),
    ),
  )

  it.live("rebuild context loads notes.md when non-empty (F14)", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const memory = yield* Memory.Service

        const sess = yield* session.create({ title: "f14 notes sess" })
        const root = yield* memory.root()
        const sessDir = path.join(root, "sessions", sess.id)

        yield* Effect.promise(async () => {
          await fs.mkdir(sessDir, { recursive: true })
          await Bun.write(path.join(sessDir, "checkpoint.md"), "# Session checkpoint\n\nseeded\n")
          await Bun.write(
            path.join(sessDir, "notes.md"),
            "# Session notes\n\n## [turn 5 · 2026-01-01T00:00:00Z]\n\nDecided to use approach X for testing recall.\n",
          )
        })

        const { text: out } = yield* cp.renderRebuildContext(sess.id)
        expect(out).toContain("# Session notes")
        expect(out).toContain("Decided to use approach X")
      }),
    ),
  )

  it.live("rebuild context skips notes.md block when missing or empty (F14)", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const cp = yield* SessionCheckpoint.Service
        const session = yield* Session.Service
        const memory = yield* Memory.Service

        const sess = yield* session.create({ title: "f14 nonotes sess" })
        const root = yield* memory.root()
        const sessDir = path.join(root, "sessions", sess.id)

        yield* Effect.promise(async () => {
          await fs.mkdir(sessDir, { recursive: true })
          await Bun.write(path.join(sessDir, "checkpoint.md"), "# Session checkpoint\n\nseeded\n")
          // No notes.md
        })

        const { text: out } = yield* cp.renderRebuildContext(sess.id)
        expect(out).not.toContain("# Session notes")
      }),
    ),
  )
})
