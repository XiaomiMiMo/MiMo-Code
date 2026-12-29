import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Database as BunDatabase } from "bun:sqlite"
import {
  assertTestDatabaseIsolation,
  assertTestGlobalIsolation,
  isIsolatedTestPath,
  isPathWithin,
  isTestProcess,
  TEST_ISOLATION_ENV,
  UnisolatedTestDatabaseError,
  UnisolatedTestEnvironmentError,
} from "@mimo-ai/shared/test-isolation"
import { assertSafeTestDatabaseReset } from "../fixture/db"

const CLI_DIR = path.resolve(import.meta.dir, "../..")
const TEST_ROOT = path.resolve(import.meta.dir, "..")

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex")
}

async function createSentinelDb(file: string): Promise<string> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const db = new BunDatabase(file)
  db.exec("CREATE TABLE sentinel (id TEXT PRIMARY KEY); INSERT INTO sentinel VALUES ('keep-me');")
  db.close()
  return sha256(await fs.readFile(file))
}

async function collectTsFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const out: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await collectTsFiles(full)))
    } else if (/\.(ts|tsx|mts|cts)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

describe("test isolation runtime guards", () => {
  test("detects test processes from env, execArgv, and argv[1] entrypoint without misclassifying production CLI args", () => {
    expect(isTestProcess({}, ["bun", "/tmp/example/app.ts"], [])).toBe(false)
    expect(isTestProcess({ NODE_ENV: "production" }, ["bun", "/tmp/example/app.ts"], [])).toBe(false)
    // Production CLI user arguments mentioning test filenames must NEVER trigger test-process detection.
    expect(isTestProcess({}, ["bun", "/$bunfs/root/mimo", "run", "fix auth.test.ts"], [])).toBe(false)
    expect(
      isTestProcess({ NODE_ENV: "production" }, ["bun", "/tmp/example/index.ts", "run", "--file", "foo.spec.ts"], []),
    ).toBe(false)

    expect(isTestProcess({ NODE_ENV: "test" }, ["bun", "/tmp/example/app.ts"], [])).toBe(true)
    expect(isTestProcess({ BUN_TEST: "1" }, ["bun", "/tmp/example/app.ts"], [])).toBe(true)
    expect(isTestProcess({}, ["node", "/tmp/example/run.mjs"], ["--test"])).toBe(true)
    expect(isTestProcess({}, ["bun", "/tmp/example/foo.test.ts"], [])).toBe(true)
    expect(isTestProcess({}, ["bun", "/tmp/example/foo.spec.ts"], [])).toBe(true)
    expect(isTestProcess({ NODE_ENV: "development" }, ["bun", "/tmp/example/foo_test.ts"], [])).toBe(true)
    expect(isTestProcess({ NODE_ENV: "development" }, ["bun", "/tmp/example/foo_spec.tsx"], [])).toBe(true)
  })

  test("allows production processes without throwing", () => {
    const prodEnv: NodeJS.ProcessEnv = { NODE_ENV: "production" }
    const prodArgv = ["mimo", "run", "fix db.test.ts"]
    expect(() =>
      assertTestGlobalIsolation(
        {
          data: "/non-isolated/data",
          cache: "/non-isolated/cache",
          config: "/non-isolated/config",
          state: "/non-isolated/state",
        },
        prodEnv,
        prodArgv,
        [],
      ),
    ).not.toThrow()
    expect(() => assertTestDatabaseIsolation("/non-isolated/mimocode.db", prodEnv, prodArgv, [])).not.toThrow()
  })

  test("allows :memory:, tmpdir, ..-prefixed names inside tmpdir, and fixture roots when isolated", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "mimocode-iso-unit-"))
    const fixtureRoot = path.join(CLI_DIR, ".mimocode-test-fixtures-iso-unit")
    await fs.mkdir(fixtureRoot, { recursive: true })
    try {
      const env: NodeJS.ProcessEnv = {
        NODE_ENV: "test",
        [TEST_ISOLATION_ENV]: "1",
        MIMOCODE_TEST_TMPDIR_ROOT: fixtureRoot,
      }
      expect(isIsolatedTestPath(":memory:", env)).toBe(true)
      expect(isIsolatedTestPath(path.join(tmp, "engine.db"), env)).toBe(true)
      expect(isPathWithin(path.join(tmp, "..dotdot-child", "engine.db"), tmp)).toBe(true)
      expect(isPathWithin(path.join(tmp, "..", "outside.db"), tmp)).toBe(false)
      expect(isIsolatedTestPath(path.join(fixtureRoot, "sub", "shared.db"), env)).toBe(true)
      expect(
        isIsolatedTestPath(path.join(fixtureRoot, "sub", "data"), {
          ...env,
          MIMOCODE_TEST_TMPDIR_ROOT: "/tmp",
          MIMOCODE_TEST_FIXTURE_ROOT: fixtureRoot,
        }),
      ).toBe(true)
      expect(isIsolatedTestPath("/opt/example/real-user/mimocode.db", env)).toBe(false)

      expect(() =>
        assertTestGlobalIsolation(
          {
            data: path.join(tmp, "share"),
            cache: path.join(tmp, "cache"),
            config: path.join(tmp, "config"),
            state: path.join(tmp, "state"),
          },
          env,
          ["bun", "suite.test.ts"],
          [],
        ),
      ).not.toThrow()

      expect(() => assertTestDatabaseIsolation(":memory:", env, ["bun", "suite.test.ts"], [])).not.toThrow()
      expect(() =>
        assertTestDatabaseIsolation(path.join(tmp, "engine.db"), env, ["bun", "suite.test.ts"], []),
      ).not.toThrow()
      expect(() =>
        assertTestDatabaseIsolation(path.join(fixtureRoot, "shared.db"), env, ["bun", "suite.test.ts"], []),
      ).not.toThrow()
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
      await fs.rm(fixtureRoot, { recursive: true, force: true })
    }
  })

  test("rejects unisolated Global paths and default DB in test processes even if home is under tmpdir", async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "mimocode-fake-home-"))
    try {
      const unisolatedEnv: NodeJS.ProcessEnv = { NODE_ENV: "test" }
      expect(() =>
        assertTestGlobalIsolation(
          {
            data: path.join(fakeHome, ".local", "share", "mimocode"),
            cache: path.join(fakeHome, ".cache", "mimocode"),
            config: path.join(fakeHome, ".config", "mimocode"),
            state: path.join(fakeHome, ".local", "state", "mimocode"),
          },
          unisolatedEnv,
          ["bun", "history.test.ts"],
          [],
        ),
      ).toThrow(UnisolatedTestEnvironmentError)

      expect(() =>
        assertTestDatabaseIsolation(
          path.join(fakeHome, ".local", "share", "mimocode", "mimocode.db"),
          unisolatedEnv,
          ["bun", "history.test.ts"],
          [],
        ),
      ).toThrow(UnisolatedTestDatabaseError)
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true })
    }
  })

  test("rejects non-isolated DB path even when MIMOCODE_TEST_ISOLATED=1", () => {
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", [TEST_ISOLATION_ENV]: "1" }
    expect(() =>
      assertTestDatabaseIsolation("/opt/example/real-home/.local/share/mimocode/mimocode.db", env, ["bun", "t.test.ts"], []),
    ).toThrow(UnisolatedTestDatabaseError)
  })

  test("assertSafeTestDatabaseReset passes in the normal preloaded test process", () => {
    expect(process.env[TEST_ISOLATION_ENV]).toBe("1")
    expect(() => assertSafeTestDatabaseReset()).not.toThrow()
  })

  test("running bun test from a subdirectory without preload leaves sentinel DB and cache/config/state untouched", async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "mimocode-unisolated-subproc-"))
    const sentinelDb = path.join(fakeHome, ".local", "share", "mimocode", "mimocode.db")
    const sentinelCacheFile = path.join(fakeHome, ".cache", "mimocode", "keep-cache")
    const configDir = path.join(fakeHome, ".config", "mimocode")
    const stateDir = path.join(fakeHome, ".local", "state", "mimocode")
    const probeFile = path.join(fakeHome, "probe-unisolated.test.ts")
    const storageEntry = path.join(CLI_DIR, "src", "storage", "index.ts")
    try {
      const beforeHash = await createSentinelDb(sentinelDb)
      await fs.mkdir(path.dirname(sentinelCacheFile), { recursive: true })
      await fs.writeFile(sentinelCacheFile, "preserve-me")
      await fs.writeFile(
        probeFile,
        [
          `import { test } from "bun:test"`,
          `test("must abort before opening db or touching Global dirs", async () => {`,
          `  const { Database } = await import(${JSON.stringify(storageEntry)})`,
          `  Database.Client()`,
          `})`,
        ].join("\n"),
      )

      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "",
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        TMPDIR: os.tmpdir(),
      }
      // Run from packages/cli/test/history where no bunfig.toml exists, mirroring
      // the exact unisolated invocation that bypasses preload.ts.
      const proc = Bun.spawn([process.execPath, "test", probeFile], {
        cwd: path.join(TEST_ROOT, "history"),
        env,
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect(code).not.toBe(0)
      expect(stdout + stderr).toMatch(/UnisolatedTest(Environment|Database)Error|Refusing to/)
      expect(sha256(await fs.readFile(sentinelDb))).toBe(beforeHash)
      expect(await fs.readFile(sentinelCacheFile, "utf8")).toBe("preserve-me")
      await expect(fs.stat(configDir)).rejects.toThrow()
      await expect(fs.stat(stateDir)).rejects.toThrow()
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true })
    }
  })

  test("Global.layer rejects unisolated test processes too", async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "mimocode-global-layer-"))
    const probeFile = path.join(fakeHome, "probe-global-layer.test.ts")
    const sharedGlobalEntry = path.resolve(CLI_DIR, "..", "shared", "src", "global.ts")
    const effectEntry = import.meta.resolve("effect")
    try {
      await fs.writeFile(
        probeFile,
        [
          `import { test } from "bun:test"`,
          `import { Effect } from ${JSON.stringify(effectEntry)}`,
          `test("Global.layer must abort in unisolated test process", async () => {`,
          `  const { Global } = await import(${JSON.stringify(sharedGlobalEntry)})`,
          `  await Effect.runPromise(Global.Service.pipe(Effect.provide(Global.layer)))`,
          `})`,
        ].join("\n"),
      )
      const proc = Bun.spawn([process.execPath, "test", probeFile], {
        cwd: path.join(TEST_ROOT, "history"),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          TMPDIR: os.tmpdir(),
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect(code).not.toBe(0)
      expect(stdout + stderr).toContain("UnisolatedTestEnvironmentError")
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true })
    }
  })

  test("Database.Client refuses an explicit MIMOCODE_DB outside temp roots even when XDG is isolated", async () => {
    const xdgRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mimocode-xdg-iso-"))
    // Place the target DB outside os.tmpdir() and outside MIMOCODE_TEST_TMPDIR_ROOT.
    const outsideDir = await fs.mkdtemp(path.join(CLI_DIR, ".mimocode-outside-sentinel-"))
    const sentinelDb = path.join(outsideDir, "real-mimocode.db")
    const probeFile = path.join(xdgRoot, "probe-bad-db.test.ts")
    const storageEntry = path.join(CLI_DIR, "src", "storage", "index.ts")
    try {
      const beforeHash = await createSentinelDb(sentinelDb)
      await fs.writeFile(
        probeFile,
        [
          `import { test } from "bun:test"`,
          `test("must abort on non-isolated MIMOCODE_DB", async () => {`,
          `  const { Database } = await import(${JSON.stringify(storageEntry)})`,
          `  Database.Client()`,
          `})`,
        ].join("\n"),
      )
      const proc = Bun.spawn([process.execPath, "test", probeFile], {
        cwd: path.join(TEST_ROOT, "history"),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: path.join(xdgRoot, "home"),
          USERPROFILE: path.join(xdgRoot, "home"),
          TMPDIR: os.tmpdir(),
          XDG_DATA_HOME: path.join(xdgRoot, "share"),
          XDG_CACHE_HOME: path.join(xdgRoot, "cache"),
          XDG_CONFIG_HOME: path.join(xdgRoot, "config"),
          XDG_STATE_HOME: path.join(xdgRoot, "state"),
          MIMOCODE_DB: sentinelDb,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect(code).not.toBe(0)
      expect(stdout + stderr).toContain("UnisolatedTestDatabaseError")
      expect(sha256(await fs.readFile(sentinelDb))).toBe(beforeHash)
    } finally {
      await fs.rm(xdgRoot, { recursive: true, force: true })
      await fs.rm(outsideDir, { recursive: true, force: true })
    }
  })

  test("static guard: tests must not perform unguarded whole-table deletes outside fixture/db.ts", async () => {
    const files = await collectTsFiles(TEST_ROOT)
    const allowed = new Set([
      path.join(TEST_ROOT, "fixture", "db.ts"),
      path.join(TEST_ROOT, "storage", "test-isolation.test.ts"),
    ])
    // Catch both single-line and multiline Drizzle whole-table deletes (without .where(...))
    // and raw SQL `DELETE FROM <table>` (without WHERE) against Database.Client / db.run / $client.exec.
    const drizzleWholeDelete = /\.delete\(\s*[A-Za-z0-9_.]+\s*\)\s*\.(?:run|all|execute)\s*\(/g
    const rawWholeDelete =
      /(?:Database\.Client\(\)|\$client|\bdb|\bclient)\s*\.\s*(?:exec|run)\s*\([^)]{0,160}?DELETE\s+FROM\s+["`]?([A-Za-z0-9_${}]+)["`]?(?:\s*;|\s*[`"'])/gi
    const violations: string[] = []
    for (const file of files) {
      if (allowed.has(file)) continue
      const content = await fs.readFile(file, "utf8")
      const lineOf = (index: number) => content.slice(0, index).split("\n").length
      drizzleWholeDelete.lastIndex = 0
      for (const match of content.matchAll(drizzleWholeDelete)) {
        const idx = match.index ?? 0
        violations.push(`${path.relative(CLI_DIR, file)}:${lineOf(idx)}: ${match[0].replace(/\s+/g, " ").trim()}`)
      }
      rawWholeDelete.lastIndex = 0
      for (const match of content.matchAll(rawWholeDelete)) {
        const idx = match.index ?? 0
        const table = match[1] ?? ""
        const snippet = match[0].replace(/\s+/g, " ").trim()
        if (/\bWHERE\b/i.test(snippet)) continue
        // Ignore temp scratch tables created inline inside a test (e.g. `_writer_audit`)
        // and `__drizzle_migrations` resets on standalone fixture SQLite files.
        if (table.startsWith("_")) continue
        violations.push(`${path.relative(CLI_DIR, file)}:${lineOf(idx)}: ${snippet}`)
      }
    }
    expect(violations).toEqual([])
  })
})
