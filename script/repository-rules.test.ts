import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import ts from "typescript"
import { checkShippedMigrations, inspect, inspectTypedProgram, portableFiles } from "./repository-rules"

describe("repository contracts", () => {
  const rules = (file: string, text: string, portable = true) => inspect(file, text, portable).map((h) => h.rule)

  test("enforces syntax-level Effect, any, and portable Node rules without matching comments or strings", () => {
    expect(rules("packages/cli/src/example.ts", '// any\nconst label = "Bun.CryptoHasher"; try {} catch {}')).toEqual([])
    expect(rules("packages/cli/src/example.ts", "Effect.gen(function*(){ try {} finally {} })")).toEqual([])
    expect(rules("packages/cli/src/example.ts", "Effect.gen(function*(){ const f = () => { try {} catch {} } })")).toEqual([])
    expect(rules("packages/cli/src/example.ts", "Effect.gen(function*(){ try {} catch {} }); type T = any")).toEqual([
      "effect-catch",
      "explicit-any",
    ])
    expect(rules("packages/cli/src/example.ts", "new Bun.CryptoHasher('sha256'); Bun.file('x')", false)).toEqual([])
    expect(rules("packages/cli/src/example.ts", "new Bun.CryptoHasher('sha256'); Bun.file('x')", true)).toEqual([
      "node-portable-core",
      "node-portable-core",
    ])
  })

  test("enforces config self-export, Drizzle snake_case & redundant column string, Copilot boundary, JS text import, and test runtime rules", () => {
    const cfg = "packages/cli/src/config/example.ts"
    expect(rules(cfg, "export const Info = {}")).toEqual(["config-self-export"])
    expect(rules(cfg, 'export * as ConfigExample from "./example"; export const Info = {}')).toEqual([])

    expect(
      rules("packages/cli/src/storage/data.sql.ts", 'sqliteTable("row", { row_id: text(), rowId: text("row_id"), id: text("id").primaryKey(), status: text().default("status") })'),
    ).toEqual(["column-snake-case", "column-redundant-name"])

    expect(
      rules("packages/cli/src/tool/bad.ts", 'import { x } from "@/provider/sdk/copilot/chat"'),
    ).toEqual(["copilot-sdk-boundary"])
    expect(
      rules("packages/cli/src/provider/provider.ts", 'import { x } from "@/provider/sdk/copilot/chat"'),
    ).toEqual([])

    expect(
      rules("packages/cli/src/workflow/bad.ts", 'import script from "./builtin/fact-check.js" with { type: "text" }'),
    ).toEqual(["no-js-text-import"])

    expect(
      rules("packages/cli/src/session/bad.ts", "SyncEvent.unsafeAsBusEvent(def)"),
    ).toEqual(["unsafe-sync-bus-publish"])

    expect(
      rules("packages/cli/test/session/bad.test.ts", "ManagedRuntime.make(layer)"),
    ).toEqual(["test-managed-runtime"])

    expect(
      rules(
        "packages/cli/src/account/bad.ts",
        'Effect.try({ try: () => { throw new AccountRepoError({ message: "missing" }) }, catch: (cause) => new AccountRepoError({ message: "db", cause }) })',
      ),
    ).toEqual(["effect-try-double-wrap"])
    expect(
      rules(
        "packages/cli/src/account/good.ts",
        'Effect.try({ try: () => { throw new AccountRepoError({ message: "missing" }) }, catch: (cause) => cause instanceof AccountRepoError ? cause : new AccountRepoError({ message: "db", cause }) })',
      ),
    ).toEqual([])
  })

  test("blocks root bun test execution for relative, dot-prefixed, Windows, and absolute packages/** paths", () => {
    const guard = path.join(import.meta.dir, "forbid-unisolated-engine-tests.ts")
    const run = (arg: string) => Bun.spawnSync([process.execPath, guard, arg], { cwd: path.resolve(import.meta.dir, "..") })
    expect(run("packages/cli/test/util/trim-diff.test.ts").exitCode).toBe(1)
    expect(run("./packages/cli/test/util/trim-diff.test.ts").exitCode).toBe(1)
    expect(run("packages\\cli\\test\\account\\repo.test.ts").exitCode).toBe(1)
    expect(run("/tmp/example/packages/cli/test/foo.test.ts").exitCode).toBe(1)
    expect(run("script/repository-rules.test.ts").exitCode).toBe(0)
  })

  test("enforces type-aware nullable cast and optional-chain undefined comparison rules", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "repo-typed-"))
    try {
      const target = path.resolve(dir, "sample.ts")
      writeFileSync(
        target,
        [
          "type Row = { col: string | null }",
          "declare const row: Row | undefined",
          "export const badCast = row?.col as string | undefined",
          "export const badGuard = row?.col !== undefined",
          "export const goodFlatten: string | undefined = row?.col ?? undefined",
          "export const goodGuard = row?.col != null",
        ].join("\n"),
      )
      const prog = ts.createProgram([target], { strict: true, target: ts.ScriptTarget.ESNext, noEmit: true })
      const findings = inspectTypedProgram(prog, new Set([target])).get(target) ?? []
      expect(findings.map((f) => f.rule)).toEqual([
        "nullable-as-undefined-cast",
        "nullable-optional-undefined-check",
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("resolves imports from the Node entry and verifies all 58 shipped migrations match frozen SHA-256", () => {
    const root = "packages/cli/src/"
    const graph: Record<string, string> = {
      [root + "node.ts"]: 'export * from "@/example";',
      [root + "example/index.ts"]: 'import "../node";',
      [root + "other.ts"]: "export {}",
    }
    expect([...portableFiles(new Set(Object.keys(graph)), (file) => graph[file]!)].sort()).toEqual([
      root + "example/index.ts",
      root + "node.ts",
    ])
    expect(checkShippedMigrations(path.resolve(import.meta.dir, ".."))).toEqual([])
  })

  test("protects old migrations and permits a new migration in a Git working tree", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "repo-rules-"))
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" })
    const write = (file: string, body: string) => {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      writeFileSync(path.join(dir, file), body)
    }
    const script = path.join(import.meta.dir, "repository-rules.ts")
    const run = () => Bun.spawnSync([process.execPath, script], { cwd: dir, env: { ...process.env, REPO_RULES_BASE: "" } })
    try {
      git("init", "-q")
      const old = "packages/cli/migration/20260101000000_example/migration.sql"
      write(old, "select 1;\n")
      git("add", ".")
      git("-c", "user.name=fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "-qm", "fixture")
      write("packages/cli/migration/20260202000000_example/migration.sql", "select 2;\n")
      expect(run().exitCode).toBe(0)
      const workflow = ".github/workflows/build.yml"
      write(workflow, "steps:\n  - run: bun install\n")
      expect(run().stderr.toString()).toContain(workflow)
      write(workflow, "steps:\n  - name: Install\n    run: bun ci\n")
      const skill = "packages/cli/src/skill/builtin/.bundle/example/SKILL.md"
      write(skill, "/home/" + "developer/project")
      expect(run().stderr.toString()).toContain(skill)
      write(skill, "/tmp/example/project")
      expect(run().exitCode).toBe(0)
      write(old, "select 3;\n")
      const result = run()
      expect(result.exitCode).toBe(1)
      expect(result.stderr.toString()).toContain(old)
      rmSync(path.join(dir, old))
      expect(run().exitCode).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
