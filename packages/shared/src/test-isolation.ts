import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * Sentinel set by the official test preloads (`packages/cli/test/preload.ts`
 * and `script/test-isolation-env.ts`) once HOME, XDG_*, and MIMOCODE_DB have
 * been redirected away from the developer's real profile.
 */
export const TEST_ISOLATION_ENV = "MIMOCODE_TEST_ISOLATED"

const TEST_FILE_PATTERN = /[._](test|spec)\.[cm]?[jt]sx?$/i

export class UnisolatedTestEnvironmentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UnisolatedTestEnvironmentError"
  }
}

export class UnisolatedTestDatabaseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UnisolatedTestDatabaseError"
  }
}

export function isTestProcess(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  execArgv: readonly string[] = process.execArgv,
): boolean {
  if (
    env.NODE_ENV === "test" ||
    env.BUN_TEST === "1" ||
    env.BUN_TEST === "true" ||
    env.VITEST === "true" ||
    Boolean(env.VITEST_WORKER_ID) ||
    Boolean(env.JEST_WORKER_ID)
  ) {
    return true
  }
  if (execArgv.some((arg) => arg === "--test" || arg.startsWith("--test-"))) {
    return true
  }
  // Only inspect the script entrypoint (argv[1]), never CLI user arguments (argv[2+]),
  // so production commands like `mimo run "fix foo.test.ts"` are never misclassified.
  const entry = argv[1]
  return Boolean(entry && !entry.startsWith("-") && TEST_FILE_PATTERN.test(entry))
}

function canonicalizePath(target: string): string {
  const abs = path.resolve(target)
  let current = abs
  const tail: string[] = []
  while (true) {
    try {
      const real = fs.realpathSync(current)
      return tail.length ? path.join(real, ...tail.reverse()) : real
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return abs
      tail.push(path.basename(current))
      current = parent
    }
  }
}

export function isPathWithin(target: string, root: string): boolean {
  const realTarget = canonicalizePath(target)
  const realRoot = canonicalizePath(root)
  const rel = path.relative(realRoot, realTarget)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

export function allowedTestRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = [os.tmpdir()]
  if (process.platform !== "win32") {
    roots.push("/tmp")
  }
  for (const key of ["TMPDIR", "MIMOCODE_TEST_TMPDIR_ROOT", "MIMOCODE_TEST_FIXTURE_ROOT"] as const) {
    const value = env[key]
    if (value && path.isAbsolute(value)) {
      roots.push(value)
    }
  }
  return roots
}

export function isIsolatedTestPath(target: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!target) return false
  if (target === ":memory:") return true
  if (!path.isAbsolute(target)) return false
  return allowedTestRoots(env).some((root) => isPathWithin(target, root))
}

const REMEDIATION =
  "Run tests via `bun run test` or `cd packages/cli && bun test <file>` so test/preload.ts isolates XDG paths and MIMOCODE_DB."

export function assertTestGlobalIsolation(
  paths: { data: string; cache: string; config: string; state: string },
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  execArgv: readonly string[] = process.execArgv,
): void {
  if (!isTestProcess(env, argv, execArgv)) return

  const isolated = env[TEST_ISOLATION_ENV] === "1"
  const explicitOverride =
    Boolean(env.MIMOCODE_HOME) ||
    Boolean(env.XDG_DATA_HOME && env.XDG_CACHE_HOME && env.XDG_CONFIG_HOME && env.XDG_STATE_HOME)

  if (!isolated && !explicitOverride) {
    throw new UnisolatedTestEnvironmentError(
      `Refusing to initialize Global paths in an unisolated test process (${paths.data}). ${REMEDIATION}`,
    )
  }

  for (const label of ["data", "cache", "config", "state"] as const) {
    const dir = paths[label]
    if (!isIsolatedTestPath(dir, env)) {
      throw new UnisolatedTestEnvironmentError(
        `Refusing to use non-isolated Global.Path.${label} (${dir}) in a test process. ${REMEDIATION}`,
      )
    }
  }
}

export function assertTestDatabaseIsolation(
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  execArgv: readonly string[] = process.execArgv,
): void {
  if (!isTestProcess(env, argv, execArgv)) return
  if (dbPath === ":memory:") return

  const isolated = env[TEST_ISOLATION_ENV] === "1"
  if (!isolated && !env.MIMOCODE_DB) {
    throw new UnisolatedTestDatabaseError(
      `Refusing to open default database (${dbPath}) in an unisolated test process without ${TEST_ISOLATION_ENV}=1 or explicit MIMOCODE_DB. ${REMEDIATION}`,
    )
  }

  if (!isIsolatedTestPath(dbPath, env)) {
    throw new UnisolatedTestDatabaseError(
      `Refusing to open non-isolated database (${dbPath}) in a test process. ${REMEDIATION}`,
    )
  }
}
