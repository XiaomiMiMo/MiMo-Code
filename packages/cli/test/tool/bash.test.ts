import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { z } from "zod"
import { Effect, Layer, ManagedRuntime } from "effect"
import { systemError } from "effect/PlatformError"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { ToolResultError } from "../../src/tool/result-error"
import { Flag } from "../../src/flag/flag"
import { Shell } from "../../src/shell/shell"
import { BashTool, DEFAULT_MAX_OUTPUT_TOKENS } from "../../src/tool/bash"
import { Instance } from "../../src/project/instance"
import { Filesystem } from "../../src/util"
import { tmpdir } from "../fixture/fixture"
import type { Permission } from "../../src/permission"
import { Agent } from "../../src/agent/agent"
import { Truncate } from "../../src/tool"
import { SessionID, MessageID } from "../../src/session/schema"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import { Plugin } from "../../src/plugin"
import { Git } from "../../src/git"

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    CrossSpawnSpawner.defaultLayer,
    AppFileSystem.defaultLayer,
    Plugin.defaultLayer,
    Truncate.defaultLayer,
    Agent.defaultLayer,
    Git.defaultLayer,
  ),
)

function initBash() {
  return runtime.runPromise(BashTool.pipe(Effect.flatMap((info) => info.init())))
}

const ctx = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make(""),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

Shell.acceptable.reset()
const quote = (text: string) => `"${text}"`
const squote = (text: string) => `'${text}'`
const projectRoot = path.join(__dirname, "../..")
const bin = quote(process.execPath.replaceAll("\\", "/"))
const bash = (() => {
  const shell = Shell.acceptable()
  if (Shell.name(shell) === "bash") return shell
  return Shell.gitbash()
})()
const shells = (() => {
  if (process.platform !== "win32") {
    const shell = Shell.acceptable()
    return [{ label: Shell.name(shell), shell }]
  }

  const list = [bash, Bun.which("pwsh"), Bun.which("powershell"), process.env.COMSPEC || Bun.which("cmd.exe")]
    .filter((shell): shell is string => Boolean(shell))
    .map((shell) => ({ label: Shell.name(shell), shell }))

  return list.filter(
    (item, i) => list.findIndex((other) => other.shell.toLowerCase() === item.shell.toLowerCase()) === i,
  )
})()
const PS = new Set(["pwsh", "powershell"])
const ps = shells.filter((item) => PS.has(item.label))

const sh = () => Shell.name(Shell.acceptable())
const evalarg = (text: string) => (sh() === "cmd" ? quote(text) : squote(text))

const fill = (mode: "lines" | "bytes", n: number) => {
  const code =
    mode === "lines"
      ? "console.log(Array.from({length:Number(Bun.argv[1])},(_,i)=>i+1).join(String.fromCharCode(10)))"
      : "process.stdout.write(String.fromCharCode(97).repeat(Number(Bun.argv[1])))"
  const text = `${bin} -e ${evalarg(code)} ${n}`
  if (PS.has(sh())) return `& ${text}`
  return text
}
const glob = (p: string) =>
  process.platform === "win32" ? Filesystem.normalizePathPattern(p) : p.replaceAll("\\", "/")

const forms = (dir: string) => {
  if (process.platform !== "win32") return [dir]
  const full = Filesystem.normalizePath(dir)
  const slash = full.replaceAll("\\", "/")
  const root = slash.replace(/^[A-Za-z]:/, "")
  return Array.from(new Set([full, slash, root, root.toLowerCase()]))
}

// Non-login zsh still reads ~/.zshenv from the developer machine, which can emit
// startup noise into bash tool stdout (e.g. a missing ~/.cargo/env). Point ZDOTDIR
// at an empty directory so shell output matches what the tests assert on.
let zdotdirCleanup: (() => Promise<void>) | undefined

async function isolateZshDotfiles() {
  if (process.platform === "win32") return
  Shell.acceptable.reset()
  if (Shell.name(Shell.acceptable()) !== "zsh") return

  const zdotdir = path.join(os.tmpdir(), `mimocode-zdotdir-${Math.random().toString(36).slice(2)}`)
  await fs.mkdir(zdotdir, { recursive: true })
  const prev = process.env.ZDOTDIR
  process.env.ZDOTDIR = zdotdir
  zdotdirCleanup = async () => {
    if (prev === undefined) delete process.env.ZDOTDIR
    else process.env.ZDOTDIR = prev
    await fs.rm(zdotdir, { recursive: true, force: true }).catch(() => {})
  }
}

async function restoreZshDotfiles() {
  await zdotdirCleanup?.()
  zdotdirCleanup = undefined
}

beforeEach(async () => {
  await isolateZshDotfiles()
})

afterEach(async () => {
  await restoreZshDotfiles()
})

const withShell = (item: { label: string; shell: string }, fn: () => Promise<void>) => async () => {
  const prev = process.env.SHELL
  process.env.SHELL = item.shell
  Shell.acceptable.reset()
  Shell.preferred.reset()
  try {
    await fn()
  } finally {
    if (prev === undefined) delete process.env.SHELL
    else process.env.SHELL = prev
    Shell.acceptable.reset()
    Shell.preferred.reset()
  }
}

const each = (name: string, fn: (item: { label: string; shell: string }) => Promise<void>) => {
  for (const item of shells) {
    test(
      `${name} [${item.label}]`,
      withShell(item, () => fn(item)),
    )
  }
}

const capture = (requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">>, stop?: Error) => ({
  ...ctx,
  ask: (req: Omit<Permission.Request, "id" | "sessionID" | "tool">) =>
    Effect.sync(() => {
      requests.push(req)
      if (stop) throw stop
    }),
})

const mustTruncate = (result: {
  metadata: { truncated?: boolean; exit?: number | null } & Record<string, unknown>
  output: string
}) => {
  if (result.metadata.truncated) return
  throw new Error(
    [`shell: ${process.env.SHELL || ""}`, `exit: ${String(result.metadata.exit)}`, "output:", result.output].join("\n"),
  )
}

describe("tool.bash", () => {
  test("exposes only command and optional limits without argument descriptions", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const timeout = Flag.MIMOCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS || 120_000
        expect(bash.description).toBe(`Execute a command in a fresh ${sh()} shell on ${process.platform} (${process.arch}). Default timeout: ${timeout} ms.`)
        const schema = z.toJSONSchema(bash.parameters)
        expect(Object.keys(schema.properties ?? {})).toEqual(["command", "timeout", "max_output_tokens"])
        expect(schema.required).toEqual(["command"])
        expect(schema.additionalProperties).toBe(false)
        expect(JSON.stringify(schema)).not.toContain('"description"')
        for (const extra of [{ workdir: "." }, { interactive: true }, { description: "example" }, { timeout: -1 }, { max_output_tokens: 1.5 }]) {
          const args = { command: "echo example", ...extra }
          await expect(Effect.runPromise(bash.execute(args, ctx))).rejects.toThrow()
        }
      },
    })
  })

  test.skipIf(process.platform === "win32")("starts a fresh shell in the session directory", async () => {
    await using tmp = await tmpdir()
    await fs.mkdir(path.join(tmp.path, "sub"))
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const run = (command: string) => Effect.runPromise(bash.execute({ command }, ctx))
        expect((await run("cd sub && export MIMO_TEST_LOCAL=1 && pwd")).output.trim()).toBe(path.join(tmp.path, "sub"))
        expect((await run('test -z "$MIMO_TEST_LOCAL" && pwd')).output.trim()).toBe(tmp.path)
      },
    })
  })

  each("basic", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const result = await Effect.runPromise(
          bash.execute(
            {
              command: "echo test",
            },
            ctx,
          ),
        )
        expect(result.metadata.exit).toBe(0)
        expect(result.metadata.output).toContain("test")
      },
    })
  })
})

describe("tool.bash git identity floor", () => {
  const savedEnv = () => ({
    GIT_AUTHOR_NAME: process.env["GIT_AUTHOR_NAME"],
    GIT_AUTHOR_EMAIL: process.env["GIT_AUTHOR_EMAIL"],
    GIT_COMMITTER_NAME: process.env["GIT_COMMITTER_NAME"],
    GIT_COMMITTER_EMAIL: process.env["GIT_COMMITTER_EMAIL"],
  })
  const restoreEnv = (saved: ReturnType<typeof savedEnv>) => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  const printGitEnv =
    process.platform === "win32"
      ? "echo GIT_AUTHOR_NAME=$env:GIT_AUTHOR_NAME; echo GIT_AUTHOR_EMAIL=$env:GIT_AUTHOR_EMAIL; echo GIT_COMMITTER_NAME=$env:GIT_COMMITTER_NAME; echo GIT_COMMITTER_EMAIL=$env:GIT_COMMITTER_EMAIL"
      : "echo GIT_AUTHOR_NAME=$GIT_AUTHOR_NAME; echo GIT_AUTHOR_EMAIL=$GIT_AUTHOR_EMAIL; echo GIT_COMMITTER_NAME=$GIT_COMMITTER_NAME; echo GIT_COMMITTER_EMAIL=$GIT_COMMITTER_EMAIL"

  each("injects the 4 GIT_* vars inherited from the repo config", async () => {
    const saved = savedEnv()
    restoreEnv({
      GIT_AUTHOR_NAME: undefined,
      GIT_AUTHOR_EMAIL: undefined,
      GIT_COMMITTER_NAME: undefined,
      GIT_COMMITTER_EMAIL: undefined,
    })
    try {
      await using tmp = await tmpdir({ git: true })
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          const bash = await initBash()
          const result = await Effect.runPromise(
            bash.execute({ command: printGitEnv }, ctx),
          )
          // The tmpdir git fixture sets user.name=Test / user.email=test@mimocode.test.
          expect(result.metadata.output).toContain("GIT_AUTHOR_NAME=Test")
          expect(result.metadata.output).toContain("GIT_AUTHOR_EMAIL=test@mimocode.test")
          expect(result.metadata.output).toContain("GIT_COMMITTER_NAME=Test")
          expect(result.metadata.output).toContain("GIT_COMMITTER_EMAIL=test@mimocode.test")
        },
      })
    } finally {
      restoreEnv(saved)
    }
  })

  each("injects NO GIT_* vars for a non-git project (worktree=/), leaving authorship to git", async () => {
    const saved = savedEnv()
    restoreEnv({
      GIT_AUTHOR_NAME: undefined,
      GIT_AUTHOR_EMAIL: undefined,
      GIT_COMMITTER_NAME: undefined,
      GIT_COMMITTER_EMAIL: undefined,
    })
    try {
      await using tmp = await tmpdir()
      const dir = path.join(tmp.path, "project")
      await fs.mkdir(dir)
      const ceiling = process.env.GIT_CEILING_DIRECTORIES
      process.env.GIT_CEILING_DIRECTORIES = tmp.path
      try {
        await Instance.provide({
          directory: dir,
          fn: async () => {
            expect(Instance.worktree).toBe("/")
            const bash = await initBash()
            const result = await Effect.runPromise(
              bash.execute({ command: printGitEnv }, ctx),
            )
            // There is no project repo to inherit from, so injecting anything would
            // override the config of whatever repo the command actually runs in
            // (GIT_AUTHOR_*/GIT_COMMITTER_* env outrank `user.name`/`user.email`).
            for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) {
              const line = result.metadata.output.split("\n").find((l) => l.trim().startsWith(`${key}=`))
              expect(line?.trim()).toBe(`${key}=`)
            }
          },
        })
      } finally {
        if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES
        else process.env.GIT_CEILING_DIRECTORIES = ceiling
      }
    } finally {
      restoreEnv(saved)
    }
  })

  each("applies the floor per-variable, not all-or-nothing, when only GIT_AUTHOR_NAME is operator-set", async () => {
    const saved = savedEnv()
    restoreEnv({
      GIT_AUTHOR_NAME: "Operator",
      GIT_AUTHOR_EMAIL: undefined,
      GIT_COMMITTER_NAME: undefined,
      GIT_COMMITTER_EMAIL: undefined,
    })
    try {
      await using tmp = await tmpdir({ git: true })
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          const bash = await initBash()
          const result = await Effect.runPromise(
            bash.execute({ command: printGitEnv }, ctx),
          )
          // The one operator-set var wins over the floor.
          expect(result.metadata.output).toContain("GIT_AUTHOR_NAME=Operator")
          // The other three are absent from process.env, so each still receives
          // the floor independently. The tmpdir git fixture sets
          // user.name=Test / user.email=test@mimocode.test.
          expect(result.metadata.output).toContain("GIT_AUTHOR_EMAIL=test@mimocode.test")
          expect(result.metadata.output).toContain("GIT_COMMITTER_NAME=Test")
          expect(result.metadata.output).toContain("GIT_COMMITTER_EMAIL=test@mimocode.test")
        },
      })
    } finally {
      restoreEnv(saved)
    }
  })
})

describe("tool.bash permissions", () => {
  each("asks for bash permission with correct pattern", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await Effect.runPromise(
          bash.execute(
            {
              command: "echo hello",
            },
            capture(requests),
          ),
        )
        expect(requests.length).toBe(1)
        expect(requests[0].permission).toBe("bash")
        expect(requests[0].patterns).toContain("echo hello")
      },
    })
  })

  each("asks for bash permission with multiple commands", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await Effect.runPromise(
          bash.execute(
            {
              command: "echo foo && echo bar",
            },
            capture(requests),
          ),
        )
        expect(requests.length).toBe(1)
        expect(requests[0].permission).toBe("bash")
        expect(requests[0].patterns).toContain("echo foo")
        expect(requests[0].patterns).toContain("echo bar")
      },
    })
  })

  for (const item of ps) {
    test(
      `parses PowerShell conditionals for permission prompts [${item.label}]`,
      withShell(item, async () => {
        await Instance.provide({
          directory: projectRoot,
          fn: async () => {
            const bash = await initBash()
            const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
            await Effect.runPromise(
              bash.execute(
                {
                  command: "Write-Host foo; if ($?) { Write-Host bar }",
                },
                capture(requests),
              ),
            )
            const bashReq = requests.find((r) => r.permission === "bash")
            expect(bashReq).toBeDefined()
            expect(bashReq!.patterns).toContain("Write-Host foo")
            expect(bashReq!.patterns).toContain("Write-Host bar")
            expect(bashReq!.always).toContain("Write-Host *")
          },
        })
      }),
    )
  }

  each("asks for external_directory permission for wildcard external paths", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const err = new Error("stop after permission")
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        const file = process.platform === "win32" ? `${process.env.WINDIR!.replaceAll("\\", "/")}/*` : "/etc/*"
        const want = process.platform === "win32" ? glob(path.join(process.env.WINDIR!, "*")) : "/etc/*"
        await expect(
          Effect.runPromise(
            bash.execute(
              {
                command: `cat ${file}`,
              },
              capture(requests, err),
            ),
          ),
        ).rejects.toThrow(err.message)
        const extDirReq = requests.find((r) => r.permission === "external_directory")
        expect(extDirReq).toBeDefined()
        expect(extDirReq!.patterns).toContain(want)
      },
    })
  })

  each("asks for bash_delete only (no bash prompt) when running rm inside the project", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "victim.txt"), "x")
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await Effect.runPromise(
          bash.execute(
            {
              command: "rm victim.txt",
            },
            capture(requests),
          ),
        )
        const deleteReq = requests.find((r) => r.permission === "bash_delete")
        expect(deleteReq).toBeDefined()
        expect(deleteReq!.patterns).toContain("rm victim.txt")
        expect(deleteReq!.metadata.command).toBe("rm victim.txt")
        // The delete UI shows the full command → a separate `bash` ask would
        // just be a second confirmation of the same thing.
        expect(requests.find((r) => r.permission === "bash")).toBeUndefined()
      },
    })
  })

  each("asks for bash_delete on destructive git subcommands", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const err = new Error("stop after permission")
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await expect(
          Effect.runPromise(
            bash.execute(
              {
                command: "git reset --hard HEAD",
              },
              capture(requests, err),
            ),
          ),
        ).rejects.toThrow(err.message)
        const deleteReq = requests.find((r) => r.permission === "bash_delete")
        expect(deleteReq).toBeDefined()
        expect(deleteReq!.patterns).toContain("git reset --hard HEAD")
        expect(requests.find((r) => r.permission === "bash")).toBeUndefined()
      },
    })
  })

  each("does not ask for bash_delete on non-destructive commands", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await Effect.runPromise(
          bash.execute(
            {
              command: "echo hello",
            },
            capture(requests),
          ),
        )
        expect(requests.find((r) => r.permission === "bash_delete")).toBeUndefined()
      },
    })
  })

  // The temp-scoped delete exemption. The interesting assertions are the
  // fail-closed ones: an exemption that mis-fires silently authorizes an
  // irreversible action, so every case it CANNOT prove must still ask.
  each("skips bash_delete for a delete confined to the OS temp dir", async () => {
    await using tmp = await tmpdir({ git: true })
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "mimocode-bash-tmpdel-"))
    await Bun.write(path.join(scratch, "scratch.txt"), "x")
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        expect(Instance.worktree).toBe(tmp.path)
        expect(Instance.containsPath(scratch)).toBe(false)
        const bash = await initBash()
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        const result = await Effect.runPromise(
          bash.execute(
            { command: `rm ${quote(path.join(scratch, "scratch.txt"))}` },
            capture(requests),
          ),
        )
        expect(result.metadata.exit).toBe(0)
        expect(await Bun.file(path.join(scratch, "scratch.txt")).exists()).toBe(false)
        expect(requests.find((r) => r.permission === "bash_delete")).toBeUndefined()
        expect(requests.find((r) => r.permission === "external_directory")?.patterns).toContain(
          glob(path.join(scratch, "*")),
        )
      },
    })
    await fs.rm(scratch, { recursive: true, force: true })
  })

  each("still asks for bash_delete when a temp path cannot be resolved", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const err = new Error("stop after permission")
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await expect(
          Effect.runPromise(
            bash.execute(
              // $BUILD_DIR is unresolvable, so the target is UNKNOWN — and
              // unknown must never be treated as temp-scoped.
              { command: "rm -rf $BUILD_DIR/*" },
              capture(requests, err),
            ),
          ),
        ).rejects.toThrow(err.message)
        expect(requests.find((r) => r.permission === "bash_delete")).toBeDefined()
      },
    })
  })

  each("still asks for bash_delete when one target of several is outside temp", async () => {
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        await Bun.write(path.join(dir, "victim.txt"), "x")
      },
    })
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "mimocode-bash-tmpdel-"))
    await Bun.write(path.join(scratch, "scratch.txt"), "x")
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const err = new Error("stop after permission")
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await expect(
          Effect.runPromise(
            bash.execute(
              {
                command: `rm ${path.join(scratch, "scratch.txt")} ${path.join(tmp.path, "victim.txt")}`,
              },
              capture(requests, err),
            ),
          ),
        ).rejects.toThrow(err.message)
        expect(requests.find((r) => r.permission === "bash_delete")).toBeDefined()
      },
    })
    await fs.rm(scratch, { recursive: true, force: true })
  })

  each("still asks for bash_delete for a project file even when the project is under temp", async () => {
    // A project genuinely living under os.tmpdir() would be exempted by a naive
    // "is it under temp?" test, taking the checkout's own files with it. The
    // shared fixture roots tmpdirs under cwd, so this case has to build the
    // project inside os.tmpdir() explicitly or it proves nothing.
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mimocode-bash-tmpproj-"))
    const project = await fs.realpath(projectRoot)
    await Bun.write(path.join(project, "victim.txt"), "x")
    await Instance.provide({
      directory: project,
      fn: async () => {
        const bash = await initBash()
        const err = new Error("stop after permission")
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await expect(
          Effect.runPromise(
            bash.execute({ command: "rm victim.txt" }, capture(requests, err)),
          ),
        ).rejects.toThrow(err.message)
        expect(requests.find((r) => r.permission === "bash_delete")).toBeDefined()
      },
    })
    await fs.rm(project, { recursive: true, force: true })
  })

  each("still asks for bash_delete on a destructive git subcommand run from temp", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const err = new Error("stop after permission")
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await expect(
          Effect.runPromise(
            bash.execute(
              // Acts on repository state, not on a path in temp — never exempt.
              { command: "git stash drop" },
              capture(requests, err),
            ),
          ),
        ).rejects.toThrow(err.message)
        expect(requests.find((r) => r.permission === "bash_delete")).toBeDefined()
      },
    })
  })

  each("still asks for bash_delete when the target is a temp root itself", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const err = new Error("stop after permission")
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await expect(
          Effect.runPromise(
            bash.execute({ command: `rm -rf ${os.tmpdir()}` }, capture(requests, err)),
          ),
        ).rejects.toThrow(err.message)
        expect(requests.find((r) => r.permission === "bash_delete")).toBeDefined()
      },
    })
  })

  test.skipIf(process.platform === "win32")("protects a nested temp root and its ancestors under /tmp", async () => {
    await using project = await tmpdir({ git: true })
    await using scratch = await tmpdir({ outsideGit: true })
    const parent = path.join(scratch.path, "private")
    const root = path.join(parent, "nested")
    const alias = path.join(scratch.path, "alias")
    await fs.mkdir(root, { recursive: true })
    await fs.symlink(root, alias)
    await Instance.provide({
      directory: project.path,
      fn: async () => {
        const bash = await initBash()
        const err = new Error("stop after permission")
        const firstAsk = async (target: string) => {
          const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
          await expect(
            Effect.runPromise(bash.execute({ command: `rm ${quote(target)}` }, capture(requests, err))),
          ).rejects.toThrow(err.message)
          return requests[0].permission
        }
        const prev = process.env.TMPDIR
        process.env.TMPDIR = alias
        try {
          expect(Instance.containsPath(scratch.path)).toBe(false)
          expect(await firstAsk(root)).toBe("bash_delete")
          expect(await firstAsk(parent)).toBe("bash_delete")
          expect(await firstAsk(scratch.path)).toBe("bash_delete")
          expect(await firstAsk(path.join(root, "child"))).toBe("external_directory")
          expect(await firstAsk(path.join(scratch.path, "priv"))).toBe("external_directory")
        } finally {
          if (prev == null) delete process.env.TMPDIR
          else process.env.TMPDIR = prev
        }
      },
    })
  })

  if (process.platform === "win32") {
    if (bash) {
      test(
        "asks for nested bash command permissions [bash]",
        withShell({ label: "bash", shell: bash }, async () => {
          await using outerTmp = await tmpdir({
            init: async (dir) => {
              await Bun.write(path.join(dir, "outside.txt"), "x")
            },
          })
          await Instance.provide({
            directory: projectRoot,
            fn: async () => {
              const bash = await initBash()
              const file = path.join(outerTmp.path, "outside.txt").replaceAll("\\", "/")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              await Effect.runPromise(
                bash.execute(
                  {
                    command: `echo $(cat "${file}")`,
                  },
                  capture(requests),
                ),
              )
              const extDirReq = requests.find((r) => r.permission === "external_directory")
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(extDirReq).toBeDefined()
              expect(extDirReq!.patterns).toContain(glob(path.join(outerTmp.path, "*")))
              expect(bashReq).toBeDefined()
              expect(bashReq!.patterns).toContain(`cat "${file}"`)
            },
          })
        }),
      )
    }
  }

  if (process.platform === "win32") {
    for (const item of ps) {
      test(
        `asks for external_directory permission for PowerShell paths after switches [${item.label}]`,
        withShell(item, async () => {
          await Instance.provide({
            directory: projectRoot,
            fn: async () => {
              const bash = await initBash()
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              await expect(
                Effect.runPromise(
                  bash.execute(
                    {
                      command: `Copy-Item -PassThru "${process.env.WINDIR!.replaceAll("\\", "/")}/win.ini" ./out`,
                    },
                    capture(requests, err),
                  ),
                ),
              ).rejects.toThrow(err.message)
              const extDirReq = requests.find((r) => r.permission === "external_directory")
              expect(extDirReq).toBeDefined()
              expect(extDirReq!.patterns).toContain(glob(path.join(process.env.WINDIR!, "*")))
            },
          })
        }),
      )
    }

    for (const item of ps) {
      test(
        `asks for nested PowerShell command permissions [${item.label}]`,
        withShell(item, async () => {
          await Instance.provide({
            directory: projectRoot,
            fn: async () => {
              const bash = await initBash()
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              const file = `${process.env.WINDIR!.replaceAll("\\", "/")}/win.ini`
              await Effect.runPromise(
                bash.execute(
                  {
                    command: `Write-Output $(Get-Content ${file})`,
                  },
                  capture(requests),
                ),
              )
              const extDirReq = requests.find((r) => r.permission === "external_directory")
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(extDirReq).toBeDefined()
              expect(extDirReq!.patterns).toContain(glob(path.join(process.env.WINDIR!, "*")))
              expect(bashReq).toBeDefined()
              expect(bashReq!.patterns).toContain(`Get-Content ${file}`)
            },
          })
        }),
      )
    }

    for (const item of ps) {
      test(
        `asks for external_directory permission for drive-relative PowerShell paths [${item.label}]`,
        withShell(item, async () => {
          await using tmp = await tmpdir()
          await Instance.provide({
            directory: tmp.path,
            fn: async () => {
              const bash = await initBash()
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              await expect(
                Effect.runPromise(
                  bash.execute(
                    {
                      command: 'Get-Content "C:../outside.txt"',
                    },
                    capture(requests, err),
                  ),
                ),
              ).rejects.toThrow(err.message)
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(glob(path.join(path.dirname(tmp.path), "*")))
            },
          })
        }),
      )
    }

    for (const item of ps) {
      test(
        `asks for external_directory permission for $HOME PowerShell paths [${item.label}]`,
        withShell(item, async () => {
          await Instance.provide({
            directory: projectRoot,
            fn: async () => {
              const bash = await initBash()
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              await expect(
                Effect.runPromise(
                  bash.execute(
                    {
                      command: 'Get-Content "$HOME/.ssh/config"',
                    },
                    capture(requests, err),
                  ),
                ),
              ).rejects.toThrow(err.message)
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(glob(path.join(os.homedir(), ".ssh", "*")))
            },
          })
        }),
      )
    }

    for (const item of ps) {
      test(
        `asks for external_directory permission for $PWD PowerShell paths [${item.label}]`,
        withShell(item, async () => {
          await using tmp = await tmpdir()
          await Instance.provide({
            directory: tmp.path,
            fn: async () => {
              const bash = await initBash()
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              await expect(
                Effect.runPromise(
                  bash.execute(
                    {
                      command: 'Get-Content "$PWD/../outside.txt"',
                    },
                    capture(requests, err),
                  ),
                ),
              ).rejects.toThrow(err.message)
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(glob(path.join(path.dirname(tmp.path), "*")))
            },
          })
        }),
      )
    }

    for (const item of ps) {
      test(
        `asks for external_directory permission for $PSHOME PowerShell paths [${item.label}]`,
        withShell(item, async () => {
          await Instance.provide({
            directory: projectRoot,
            fn: async () => {
              const bash = await initBash()
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              await expect(
                Effect.runPromise(
                  bash.execute(
                    {
                      command: 'Get-Content "$PSHOME/outside.txt"',
                    },
                    capture(requests, err),
                  ),
                ),
              ).rejects.toThrow(err.message)
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(glob(path.join(path.dirname(item.shell), "*")))
            },
          })
        }),
      )
    }

    for (const item of ps) {
      test(
        `asks for external_directory permission for missing PowerShell env paths [${item.label}]`,
        withShell(item, async () => {
          const key = "MIMOCODE_TEST_MISSING"
          const prev = process.env[key]
          delete process.env[key]
          try {
            await Instance.provide({
              directory: projectRoot,
              fn: async () => {
                const bash = await initBash()
                const err = new Error("stop after permission")
                const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
                const root = path.parse(process.env.WINDIR!).root.replace(/[\\/]+$/, "")
                await expect(
                  Effect.runPromise(
                    bash.execute(
                      {
                        command: `Get-Content -Path "${root}$env:${key}\\Windows\\win.ini"`,
                      },
                      capture(requests, err),
                    ),
                  ),
                ).rejects.toThrow(err.message)
                const extDirReq = requests.find((r) => r.permission === "external_directory")
                expect(extDirReq).toBeDefined()
                expect(extDirReq!.patterns).toContain(glob(path.join(process.env.WINDIR!, "*")))
              },
            })
          } finally {
            if (prev === undefined) delete process.env[key]
            else process.env[key] = prev
          }
        }),
      )
    }

    for (const item of ps) {
      test(
        `asks for external_directory permission for PowerShell env paths [${item.label}]`,
        withShell(item, async () => {
          await Instance.provide({
            directory: projectRoot,
            fn: async () => {
              const bash = await initBash()
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              await Effect.runPromise(
                bash.execute(
                  {
                    command: "Get-Content $env:WINDIR/win.ini",
                  },
                  capture(requests),
                ),
              )
              const extDirReq = requests.find((r) => r.permission === "external_directory")
              expect(extDirReq).toBeDefined()
              expect(extDirReq!.patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
            },
          })
        }),
      )
    }

    for (const item of ps) {
      test(
        `asks for external_directory permission for PowerShell FileSystem paths [${item.label}]`,
        withShell(item, async () => {
          await Instance.provide({
            directory: projectRoot,
            fn: async () => {
              const bash = await initBash()
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              await expect(
                Effect.runPromise(
                  bash.execute(
                    {
                      command: `Get-Content -Path FileSystem::${process.env.WINDIR!.replaceAll("\\", "/")}/win.ini`,
                    },
                    capture(requests, err),
                  ),
                ),
              ).rejects.toThrow(err.message)
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
            },
          })
        }),
      )
    }

    for (const item of ps) {
      test(
        `asks for external_directory permission for braced PowerShell env paths [${item.label}]`,
        withShell(item, async () => {
          await Instance.provide({
            directory: projectRoot,
            fn: async () => {
              const bash = await initBash()
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              await expect(
                Effect.runPromise(
                  bash.execute(
                    {
                      command: "Get-Content ${env:WINDIR}/win.ini",
                    },
                    capture(requests, err),
                  ),
                ),
              ).rejects.toThrow(err.message)
              expect(requests[0]?.permission).toBe("external_directory")
              if (requests[0]?.permission !== "external_directory") return
              expect(requests[0].patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
            },
          })
        }),
      )
    }

    for (const item of ps) {
      test(
        `treats Set-Location like cd for permissions [${item.label}]`,
        withShell(item, async () => {
          await Instance.provide({
            directory: projectRoot,
            fn: async () => {
              const bash = await initBash()
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              await Effect.runPromise(
                bash.execute(
                  {
                    command: "Set-Location C:/Windows",
                  },
                  capture(requests),
                ),
              )
              const extDirReq = requests.find((r) => r.permission === "external_directory")
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(extDirReq).toBeDefined()
              expect(extDirReq!.patterns).toContain(
                Filesystem.normalizePathPattern(path.join(process.env.WINDIR!, "*")),
              )
              expect(bashReq).toBeUndefined()
            },
          })
        }),
      )
    }

    for (const item of ps) {
      test(
        `does not add nested PowerShell expressions to permission prompts [${item.label}]`,
        withShell(item, async () => {
          await Instance.provide({
            directory: projectRoot,
            fn: async () => {
              const bash = await initBash()
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              await Effect.runPromise(
                bash.execute(
                  {
                    command: "Write-Output ('a' * 3)",
                  },
                  capture(requests),
                ),
              )
              const bashReq = requests.find((r) => r.permission === "bash")
              expect(bashReq).toBeDefined()
              expect(bashReq!.patterns).not.toContain("a * 3")
              expect(bashReq!.always).not.toContain("a *")
            },
          })
        }),
      )
    }
  }

  each("asks for external_directory permission when cd to parent", async () => {
    // git: true keeps worktree scoped to tmp.path; otherwise project detection
    // walks up to the repo root and treats sibling fixture dirs as in-worktree.
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const err = new Error("stop after permission")
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await expect(
          Effect.runPromise(
            bash.execute(
              {
                command: "cd ../",
              },
              capture(requests, err),
            ),
          ),
        ).rejects.toThrow(err.message)
        const extDirReq = requests.find((r) => r.permission === "external_directory")
        expect(extDirReq).toBeDefined()
      },
    })
  })

  each("asks for external_directory permission when cd target is outside project", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        expect(Instance.worktree).toBe(tmp.path)
        expect(Instance.containsPath(os.tmpdir())).toBe(false)
        const bash = await initBash()
        const err = new Error("stop after permission")
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await expect(
          Effect.runPromise(
            bash.execute(
              {
                command: `cd ${quote(os.tmpdir())}`,
              },
              capture(requests, err),
            ),
          ),
        ).rejects.toThrow(err.message)
        const extDirReq = requests.find((r) => r.permission === "external_directory")
        expect(extDirReq).toBeDefined()
        expect(extDirReq!.patterns).toContain(glob(path.join(os.tmpdir(), "*")))
      },
    })
  })

  if (process.platform === "win32") {
    test("normalizes external_directory cd target variants on Windows", async () => {
      const err = new Error("stop after permission")
      await using outerTmp = await tmpdir()
      await using tmp = await tmpdir()
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          const bash = await initBash()
          const want = Filesystem.normalizePathPattern(path.join(outerTmp.path, "*"))

          for (const dir of forms(outerTmp.path)) {
            const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
            await expect(
              Effect.runPromise(
                bash.execute(
                  {
                    command: `cd ${quote(dir)}`,
                  },
                  capture(requests, err),
                ),
              ),
            ).rejects.toThrow(err.message)

            const extDirReq = requests.find((r) => r.permission === "external_directory")
            expect({ dir, patterns: extDirReq?.patterns, always: extDirReq?.always }).toEqual({
              dir,
              patterns: [want],
              always: [want],
            })
          }
        },
      })
    })

    if (bash) {
      test(
        "uses Git Bash /tmp semantics for external cd target",
        withShell({ label: "bash", shell: bash }, async () => {
          await Instance.provide({
            directory: projectRoot,
            fn: async () => {
              const bash = await initBash()
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              const want = glob(path.join(os.tmpdir(), "*"))
              await expect(
                Effect.runPromise(
                  bash.execute(
                    {
                      command: `cd ${quote("/tmp")}`,
                    },
                    capture(requests, err),
                  ),
                ),
              ).rejects.toThrow(err.message)
              expect(requests[0]).toMatchObject({
                permission: "external_directory",
                patterns: [want],
                always: [want],
              })
            },
          })
        }),
      )

      test(
        "uses Git Bash /tmp semantics for external file paths",
        withShell({ label: "bash", shell: bash }, async () => {
          await Instance.provide({
            directory: projectRoot,
            fn: async () => {
              const bash = await initBash()
              const err = new Error("stop after permission")
              const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
              const want = glob(path.join(os.tmpdir(), "*"))
              await expect(
                Effect.runPromise(
                  bash.execute(
                    {
                      command: "cat /tmp/opencode-does-not-exist",
                    },
                    capture(requests, err),
                  ),
                ),
              ).rejects.toThrow(err.message)
              expect(requests[0]).toMatchObject({
                permission: "external_directory",
                patterns: [want],
                always: [want],
              })
            },
          })
        }),
      )
    }
  }

  each("asks for external_directory permission when file arg is outside project", async () => {
    await using outerTmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "outside.txt"), "x")
      },
    })
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const err = new Error("stop after permission")
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        const filepath = path.join(outerTmp.path, "outside.txt")
        await expect(
          Effect.runPromise(
            bash.execute(
              {
                command: `cat ${filepath}`,
              },
              capture(requests, err),
            ),
          ),
        ).rejects.toThrow(err.message)
        const extDirReq = requests.find((r) => r.permission === "external_directory")
        const expected = glob(path.join(outerTmp.path, "*"))
        expect(extDirReq).toBeDefined()
        expect(extDirReq!.patterns).toContain(expected)
        expect(extDirReq!.always).toContain(expected)
      },
    })
  })

  each("does not ask for external_directory permission when rm inside project", async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(path.join(dir, "tmpfile"), "x")
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await Effect.runPromise(
          bash.execute(
            {
              command: `rm -rf ${path.join(tmp.path, "nested")}`,
            },
            capture(requests),
          ),
        )
        const extDirReq = requests.find((r) => r.permission === "external_directory")
        expect(extDirReq).toBeUndefined()
      },
    })
  })

  each("includes always patterns for auto-approval", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await Effect.runPromise(
          bash.execute(
            {
              command: "git log --oneline -5",
            },
            capture(requests),
          ),
        )
        expect(requests.length).toBe(1)
        expect(requests[0].always.length).toBeGreaterThan(0)
        expect(requests[0].always.some((item) => item.endsWith("*"))).toBe(true)
      },
    })
  })

  each("does not ask for bash permission when command is cd only", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await Effect.runPromise(
          bash.execute(
            {
              command: "cd .",
            },
            capture(requests),
          ),
        )
        const bashReq = requests.find((r) => r.permission === "bash")
        expect(bashReq).toBeUndefined()
      },
    })
  })

  each("matches redirects in permission pattern", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const err = new Error("stop after permission")
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await expect(
          Effect.runPromise(
            bash.execute(
              { command: "echo test > output.txt" },
              capture(requests, err),
            ),
          ),
        ).rejects.toThrow(err.message)
        const bashReq = requests.find((r) => r.permission === "bash")
        expect(bashReq).toBeDefined()
        expect(bashReq!.patterns).toContain("echo test > output.txt")
      },
    })
  })

  each("always pattern has space before wildcard to not include different commands", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
        await Effect.runPromise(bash.execute({ command: "ls -la" }, capture(requests)))
        const bashReq = requests.find((r) => r.permission === "bash")
        expect(bashReq).toBeDefined()
        expect(bashReq!.always[0]).toBe("ls *")
      },
    })
  })
})

describe("tool.bash abort", () => {
  test("preserves output when aborted", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const controller = new AbortController()
        const collected: string[] = []
        const res = await Effect.runPromise(
          bash.execute(
            {
              command: `echo before && sleep 30`,
            },
            {
              ...ctx,
              abort: controller.signal,
              metadata: (input) =>
                Effect.sync(() => {
                  const output = (input.metadata as { output?: string })?.output
                  if (output && output.includes("before") && !controller.signal.aborted) {
                    collected.push(output)
                    controller.abort()
                  }
                }),
            },
          ),
        )
        expect(res.output).toContain("before")
        expect(res.output).toContain("User aborted the command")
        expect(collected.length).toBeGreaterThan(0)
      },
    })
  }, 15_000)

  test("distinguishes an explicit exit 124 from a timer expiry", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const result = await Effect.runPromise(bash.execute({ command: "exit 124" }, ctx))
        expect(result.metadata.exit).toBe(124)
        expect(result.metadata).not.toHaveProperty("timedOut")
      },
    })
  })

  test.skipIf(process.platform === "win32")("distinguishes signal termination from a numeric exit and timeout", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const run = (command: string) => Effect.runPromise(bash.execute({ command, timeout: 1500 }, ctx))
        const killed = await run("echo before; kill -TERM $$")
        expect(killed.metadata).toMatchObject({ exit: 143, signal: "SIGTERM" })
        expect(killed.metadata).not.toHaveProperty("timedOut")
        expect(killed.output).toContain("before")
        expect(killed.output).toContain("SIGTERM")

        const exited = await run("exit 143")
        expect(exited.metadata.exit).toBe(143)
        expect(exited.metadata).not.toHaveProperty("signal")
        expect(exited.output).not.toContain("SIGTERM")
      },
    })
  })

  test.skipIf(process.platform === "win32")("preserves shell status when a descendant holds an output pipe", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const run = (command: string) => Effect.runPromise(bash.execute({ command, timeout: 300 }, ctx))
        const exited = await run("sleep 1.5 >/dev/null & echo before; exit 7")
        expect(exited.metadata.exit).toBe(7)
        expect(exited.metadata).not.toHaveProperty("timedOut")
        expect(exited.output).toContain("before")
        expect(exited.output).toContain("open output pipes")
        const killed = await run("sleep 1.5 2>/dev/null & echo before >&2; kill -TERM $$")
        expect(killed.metadata).toMatchObject({ exit: 143, signal: "SIGTERM" })
        expect(killed.metadata).not.toHaveProperty("timedOut")
        expect(killed.output).toContain("before")
        expect(killed.output).toContain("SIGTERM")
      },
    })
  })

  test.skipIf(process.platform === "win32")("reads delayed output from a background writer before the deadline", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const result = await Effect.runPromise(
          bash.execute({ command: "(sleep 0.5; echo later) & echo before; exit 0", timeout: 3000 }, ctx),
        )
        expect(result.metadata.exit).toBe(0)
        expect(result.output).toContain("before")
        expect(result.output).toContain("later")
        expect(result.output).not.toContain("open output pipes")
      },
    })
  })

  test("terminates command on timeout", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const result = Effect.runPromise(bash.execute({ command: "echo started && sleep 60", timeout: 500 }, ctx))
        await expect(result).rejects.toBeInstanceOf(ToolResultError)
        await expect(result).rejects.toThrow("started")
        await expect(result).rejects.toMatchObject({
          toolResultMetadata: { exit: 124, timedOut: true, timeoutMs: 500 },
        })
        await expect(result).rejects.toThrow("retry with a larger timeout value in milliseconds")
      },
    })
  }, 15_000)

  test.skipIf(process.platform === "win32")("decodes split UTF-8 independently on stdout and stderr", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const command = String.raw`printf '\344'; sleep .08; printf 'mark' >&2; sleep .08; printf '\270\255'`
        const result = await Effect.runPromise(bash.execute({ command }, ctx))
        expect(result.output).toContain("中")
        expect(result.output).toContain("mark")
        expect(result.output).not.toContain("\uFFFD")
        expect(result.metadata.exit).toBe(0)
      },
    })
  })

  test.skipIf(process.platform === "win32")("captures stderr in output", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const result = await Effect.runPromise(
          bash.execute(
            {
              command: `echo stdout_msg && echo stderr_msg >&2`,
            },
            ctx,
          ),
        )
        expect(result.output).toContain("stdout_msg")
        expect(result.output).toContain("stderr_msg")
        expect(result.metadata.exit).toBe(0)
      },
    })
  })

  for (const label of ["bash", "zsh"]) {
    const shell = Bun.which(label)
    if (!shell || process.platform === "win32") continue
    test(
      `head preserves errexit in subshells and functions [${label}]`,
      withShell({ label, shell }, async () => {
        await Instance.provide({
          directory: projectRoot,
          fn: async () => {
            const tool = await initBash()
            for (const command of [
              "set -e; (false; echo unexpected) | head -1; echo continued",
              "(set -e; false; echo unexpected) | head -1",
              "set -e; f() { false; echo unexpected; }; f | head -1; echo continued",
              "f() { set -e; false; echo unexpected; }; f | head -1",
            ]) {
              const result = await Effect.runPromise(tool.execute({ command }, ctx))
              expect(result.output).not.toContain("unexpected")
              expect(result.output).not.toContain("continued")
              expect(result.metadata.exit).toBe(1)
            }
          },
        })
      }),
    )
    test(
      `pipefail preserves failures and expected pipeline exits [${label}]`,
      withShell({ label, shell }, async () => {
        await Instance.provide({
          directory: projectRoot,
          fn: async () => {
            const tool = await initBash()
            const run = (command: string) => Effect.runPromise(tool.execute({ command }, ctx))
            const failed = await run("cd . && sh -c 'echo failed >&2; exit 7' 2>&1 | tail -5 && echo unexpected")
            expect(failed.metadata.exit).toBe(7)
            expect(failed.output).toContain("failed")
            expect(failed.output).not.toContain("unexpected")
            expect((await run("yes | head -1 && echo done")).output).toContain("done")
            expect((await run("yes | cat | head -1")).metadata.exit).toBe(0)
            expect((await run("cd . && yes | grep y 2>&1 | head -1")).metadata.exit).toBe(0)
            expect((await run("(yes) | head -1")).metadata.exit).toBe(0)
            expect((await run("yes | head -1 | sh -c 'exit 8'")).metadata.exit).toBe(8)
            expect((await run("printf '你好' | grep missing 2>&1 | tail -1")).metadata.exit).toBe(0)
            expect((await run("sh -c 'exit 141' | cat")).metadata.exit).toBe(141)
            expect((await run("false | head -1")).metadata.exit).toBe(1)
            expect((await run("cd . && grep missing /dev/null 2>&1 | head -5")).metadata.exit).toBe(0)
            expect((await run("grep missing /dev/null | tail -5")).metadata.exit).toBe(0)
            expect((await run("grep pipefail /dev/null | head -1")).metadata.exit).toBe(0)
            expect((await run("grep missing /dev/null/example 2>&1 | head -5")).metadata.exit).toBe(2)
            expect((await run("sh -c 'exit 9' | grep missing | head -5")).metadata.exit).toBe(9)
            expect((await run("printf data | grep missing")).metadata.exit).toBe(1)
            expect((await run("grep missing /dev/null")).metadata.exit).toBe(1)
            expect((await run('value=$(printf ok | head -1) && echo "$value"')).output.trim()).toBe("ok")
            expect((await run('value=$(grep missing /dev/null | head -1) && echo empty')).output.trim()).toBe("empty")
            expect((await run("value=$(sh -c 'exit 7' | head -1)")).metadata.exit).toBe(7)
            expect((await run("false | tail -1 || echo recovered")).output).toContain("recovered")
            expect((await run("set +o pipefail; false | tail -1")).metadata.exit).toBe(0)
            expect((await run("set -o pipefail; grep missing /dev/null | tail -1")).metadata.exit).toBe(1)
            expect((await run("printf '%s' 'grep missing | head -1'")).output).toContain("grep missing | head -1")
            const statuses = label === "bash" ? "${PIPESTATUS[0]}" : "${pipestatus[1]}"
            expect((await run(`grep missing /dev/null | tail -1; echo code=${statuses}`)).output).toContain("code=1")
          },
        })
      }),
    )
  }

  test("returns non-zero exit code", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const result = await Effect.runPromise(
          bash.execute(
            {
              command: `exit 42`,
            },
            ctx,
          ),
        )
        expect(result.metadata.exit).toBe(42)
      },
    })
  })

  test("drains stdout and stderr after exit while metadata delivery is pending", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const result = await Effect.runPromise(
          bash.execute(
            {
              command: `echo first && sleep 0.05 && echo final_stdout && echo final_stderr >&2`,
            },
            {
              ...ctx,
              metadata: (input) =>
                (input.metadata as { output?: string })?.output ? Effect.sleep("200 millis") : Effect.void,
            },
          ),
        )
        expect(result.metadata.exit).toBe(0)
        expect(result.output).toContain("first")
        expect(result.output).toContain("final_stdout")
        expect(result.output).toContain("final_stderr")
      },
    })
  })

  test("streams metadata updates progressively", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const updates: string[] = []
        const result = await Effect.runPromise(
          bash.execute(
            {
              command: `echo first && sleep 0.1 && echo second`,
            },
            {
              ...ctx,
              metadata: (input) =>
                Effect.sync(() => {
                  const output = (input.metadata as { output?: string })?.output
                  if (output) updates.push(output)
                }),
            },
          ),
        )
        expect(result.output).toContain("first")
        expect(result.output).toContain("second")
        expect(updates.length).toBeGreaterThan(1)
      },
    })
  })
})

describe("tool.bash truncation", () => {
  test("a tight context shortens only default success previews and saves the original", async () => {
    const raw = process.env.MIMOCODE_BASH_RAW
    const cleaner = Flag.MIMOCODE_EXPERIMENTAL_TOKEN_EFFICIENCY
    delete process.env.MIMOCODE_BASH_RAW
    Flag.MIMOCODE_EXPERIMENTAL_TOKEN_EFFICIENCY = false
    try {
      await using tmp = await tmpdir()
      await Instance.provide({
        directory: tmp.path,
        fn: async () => {
          const bash = await initBash()
          const narrow = { ...ctx, remainingContext: 12_000 }
          const command = fill("bytes", 50_000)
          const full = "a".repeat(50_000)
          const result = await Effect.runPromise(bash.execute({ command }, narrow))
          mustTruncate(result)
          const file = result.metadata.outputPath
          if (typeof file !== "string") throw new Error("missing complete output")
          expect(await Filesystem.readText(file)).toBe(full)
          expect(result.output.endsWith(`Full output saved to: ${file}`)).toBe(true)
          expect(result.output.length).toBeLessThan(full.length)
          const modest = await Effect.runPromise(bash.execute({ command: fill("bytes", 40_000) }, narrow))
          expect(modest.output).toBe("a".repeat(40_000))
          expect(modest.metadata.truncated).toBe(false)
          expect((await Effect.runPromise(bash.execute({ command, max_output_tokens: 20_000 }, narrow))).output).toBe(full)
          expect((await Effect.runPromise(bash.execute({ command }, { ...ctx, remainingContext: 200_000 }))).output).toBe(full)
          expect((await Effect.runPromise(bash.execute({ command }, { ...ctx, remainingContext: 900_000 }))).output).toBe(full)

          const storage = await runtime.runPromise(Effect.service(Truncate.Service))
          const error = systemError({ _tag: "AlreadyExists", module: "FileSystem", method: "makeDirectory" })
          const blocked = await runtime.runPromise(
            BashTool.pipe(
              Effect.flatMap((info) => info.init()),
              Effect.provideService(Truncate.Service, { ...storage, write: () => Effect.die(error) }),
            ),
          )
          const fallback = await Effect.runPromise(blocked.execute({ command }, narrow))
          expect(fallback.output).toBe(full)
          expect(fallback.metadata.truncated).toBe(false)
          expect(fallback.metadata.outputPath).toBeUndefined()
          const required = await Effect.runPromiseExit(blocked.execute({ command, max_output_tokens: 1000 }, narrow))
          expect(required._tag).toBe("Failure")

          if (process.platform !== "win32") {
            const failed = await Effect.runPromise(bash.execute({ command: command + "; exit 1" }, narrow))
            expect(failed.metadata.exit).toBe(1)
            expect(failed.output).toBe(full)
            expect((await Effect.runPromise(bash.execute({ command: command + " # raw" }, narrow))).output).toBe(full)
          }
        },
      })
    } finally {
      Flag.MIMOCODE_EXPERIMENTAL_TOKEN_EFFICIENCY = cleaner
      if (raw == null) delete process.env.MIMOCODE_BASH_RAW
      else process.env.MIMOCODE_BASH_RAW = raw
    }
  })

  test("retains complete trailing lines including empty lines at the byte boundary", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const code = 'process.stdout.write("x".repeat(100) + "\\n界\\n\\nend")'
        const command = `${PS.has(sh()) ? "& " : ""}${bin} -e ${evalarg(code)}`
        const result = await Effect.runPromise(bash.execute({ command, max_output_tokens: 4 }, ctx))
        mustTruncate(result)
        expect(result.output).toContain("tokens truncated…\n界\n\nend\n\nFull output saved to:")
      },
    })
  })

  test("keeps the diagnostic across a short final write after a large chunk", async () => {
    await using tmp = await tmpdir()
    const start = "x".repeat(8192) + "\nlast: 界"
    const end = "!\r\n"
    await Bun.write(
      path.join(tmp.path, "split.cjs"),
      `process.stdout.write(${JSON.stringify(start)}); setTimeout(() => process.stdout.write(${JSON.stringify(end)}), 60)`,
    )
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()
        const command = `${PS.has(sh()) ? "& " : ""}${bin} split.cjs`
        const result = await Effect.runPromise(bash.execute({ command, max_output_tokens: 8 }, ctx))
        mustTruncate(result)
        expect(result.output).toContain("tokens truncated…\nlast: 界!\r\n")
        expect(result.output).not.toContain("\uFFFD")
        expect(await Filesystem.readText(result.metadata.outputPath!)).toBe(start + end)
      },
    })
  })

  test("keeps a UTF-8 tail for a long line ending in a newline", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const code = 'console.log("界".repeat(2000) + "END")'
        const command = `${PS.has(sh()) ? "& " : ""}${bin} -e ${evalarg(code)}`
        const result = await Effect.runPromise(bash.execute({ command, max_output_tokens: 100 }, ctx))
        mustTruncate(result)
        expect(result.output).toContain("界界END")
        expect(result.output).not.toContain("�")
      },
    })
  })

  test("does not truncate many short lines within the token budget", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const lineCount = 5000
        const result = await Effect.runPromise(
          bash.execute(
            {
              command: fill("lines", lineCount),
            },
            ctx,
          ),
        )
        expect((result.metadata as { truncated?: boolean }).truncated).toBe(false)
        expect(result.output).toContain(String(lineCount))
      },
    })
  })

  test("truncates output exceeding the default token limit", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const byteCount = DEFAULT_MAX_OUTPUT_TOKENS * 4 + 10000
        const result = await Effect.runPromise(
          bash.execute(
            {
              command: fill("bytes", byteCount),
            },
            ctx,
          ),
        )
        mustTruncate(result)
        expect(result.output).toContain(
          `Warning: truncated output (original token count: ${Math.ceil(byteCount / 4)})`,
        )
        expect(result.output).toContain("tokens truncated…")
        expect(result.output).toMatch(/Full output saved to:\s+\S+/)
      },
    })
  })

  test("limits output by approximate tokens and appends the tool storage path", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const result = await Effect.runPromise(
          bash.execute(
            {
              command: fill("bytes", 5000),
              max_output_tokens: 100,
            },
            ctx,
          ),
        )
        mustTruncate(result)

        const filepath = (result.metadata as { outputPath?: string }).outputPath
        expect(filepath).toBeTruthy()
        expect(result.output).toContain("Warning: truncated output (original token count: 1250)")
        expect(result.output).toContain("tokens truncated…")
        expect(result.output.endsWith(`Full output saved to: ${filepath}`)).toBe(true)
        expect(await Filesystem.readText(filepath!)).toBe("a".repeat(5000))
      },
    })
  })

  test("does not truncate small output", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const result = await Effect.runPromise(
          bash.execute(
            {
              command: "echo hello",
            },
            ctx,
          ),
        )
        expect((result.metadata as { truncated?: boolean }).truncated).toBe(false)
        expect(result.output).toContain("hello")
      },
    })
  })

  test("full output is saved to file when truncated", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const lineCount = 30_000
        const result = await Effect.runPromise(
          bash.execute(
            {
              command: fill("lines", lineCount),
            },
            ctx,
          ),
        )
        mustTruncate(result)

        const filepath = (result.metadata as { outputPath?: string }).outputPath
        expect(filepath).toBeTruthy()

        const saved = await Filesystem.readText(filepath!)
        const lines = saved.trim().split(/\r?\n/)
        expect(lines.length).toBe(lineCount)
        expect(lines[0]).toBe("1")
        expect(lines[lineCount - 1]).toBe(String(lineCount))
      },
    })
  })
})

describe("tool.bash hotpath throttling and buffering", () => {
  test("throttles metadata writes under 5,000 tiny chunk bursts and flushes final output", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const updates: string[] = []
        // Emit 5,000 small stdout writes in rapid succession (~55 KB total).
        const script =
          "for (let i = 1; i <= 5000; i++) process.stdout.write(`chunk-${i}\\n`)"
        const command = PS.has(sh()) ? `& ${bin} -e ${evalarg(script)}` : `${bin} -e ${evalarg(script)}`

        const result = await Effect.runPromise(
          bash.execute(
            {
              command,
            },
            {
              ...ctx,
              metadata: (input) =>
                Effect.sync(() => {
                  const out = (input.metadata as { output?: string })?.output
                  if (out !== undefined) updates.push(out)
                }),
            },
          ),
        )

        expect(result.metadata.exit).toBe(0)
        // Initial empty update + throttled updates + final flush: orders of magnitude below 5,000.
        expect(updates.length).toBeGreaterThanOrEqual(2)
        expect(updates.length).toBeLessThan(25)
        // Final streamed metadata must match the returned final metadata preview.
        const lastMeta = updates.at(-1)!
        expect(lastMeta).toBe(result.metadata.output)
        expect(lastMeta.startsWith("...\n\n")).toBe(true)
        expect(lastMeta.length).toBe("...\n\n".length + 30_000)
        expect(lastMeta).toContain("chunk-5000")
        expect(result.output).toContain("chunk-1\n")
        expect(result.output).toContain("chunk-5000")
      },
    })
  })

  test("flushes throttled metadata on trailing interval while command is still running", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const updates: string[] = []
        const controller = new AbortController()
        // Emit first, then 25ms later emit second (within the 150ms window), then sleep.
        // Trailing flush must deliver "second" before we abort (without waiting for exit).
        const script =
          'process.stdout.write("first\\n"); setTimeout(() => process.stdout.write("second\\n"), 25); setTimeout(() => {}, 30000);'
        const command = PS.has(sh()) ? `& ${bin} -e ${evalarg(script)}` : `${bin} -e ${evalarg(script)}`

        const result = await Effect.runPromise(
          bash.execute(
            {
              command,
            },
            {
              ...ctx,
              abort: controller.signal,
              metadata: (input) =>
                Effect.sync(() => {
                  const out = (input.metadata as { output?: string })?.output
                  if (out) {
                    updates.push(out)
                    if (out.includes("second") && !controller.signal.aborted) {
                      controller.abort()
                    }
                  }
                }),
            },
          ),
        )

        expect(updates.some((u) => u.includes("first"))).toBe(true)
        expect(updates.some((u) => u.includes("second"))).toBe(true)
        expect(result.output).toContain("second")
        expect(result.output).toContain("User aborted the command")
      },
    })
  }, 15_000)

  test("preserves exact head/tail/spill and multibyte UTF-8 boundaries across rolling compaction", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        // max_output_tokens = 64 => bytes = 256, halfBytes = 128, keep = 512.
        // Write 3,000 chunks (> 1024 to exercise rolling head-index compaction) including
        // 3-byte UTF-8 characters crossing the 128-byte head boundary.
        const script = [
          'process.stdout.write("a".repeat(127) + "中" + "HEAD_AFTER\\n");',
          "for (let i = 1; i <= 2500; i++) process.stdout.write(`row-${i}-é\\n`);",
        ].join(" ")
        const command = PS.has(sh()) ? `& ${bin} -e ${evalarg(script)}` : `${bin} -e ${evalarg(script)}`

        const result = await Effect.runPromise(
          bash.execute(
            {
              command,
              max_output_tokens: 64,
            },
            ctx,
          ),
        )

        mustTruncate(result)
        const filepath = (result.metadata as { outputPath?: string }).outputPath
        expect(filepath).toBeTruthy()

        // Full archive on disk must contain the exact raw stream from byte 0 to the end.
        const expectedHead = "a".repeat(127) + "中" + "HEAD_AFTER\n"
        const expectedLines = Array.from({ length: 2500 }, (_, i) => `row-${i + 1}-é\n`).join("")
        const expectedFull = expectedHead + expectedLines
        const saved = await Filesystem.readText(filepath!)
        expect(saved).toBe(expectedFull)

        // Inline output must preserve valid UTF-8 head (stopped cleanly before '中', never skipping
        // to glue later characters) and the final tail line.
        expect(result.output).not.toContain("\uFFFD")
        expect(result.output).toContain(
          `Warning: truncated output (original token count: ${Math.ceil(Buffer.byteLength(expectedFull, "utf-8") / 4)})\n\n${"a".repeat(127)}\n…`,
        )
        expect(result.output).not.toContain("HEAD_AFTER")
        expect(result.output).toContain("row-2500-é")
        expect(result.output.endsWith(`Full output saved to: ${filepath}`)).toBe(true)
      },
    })
  })

  test("keeps final streamed ctx.metadata consistent with returned preview on abort and timeout", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const bash = await initBash()

        // 1. Abort case: stream bursts continuously and abort mid-flight.
        const abortUpdates: string[] = []
        const controller = new AbortController()
        const abortScript =
          'let i = 0; const t = setInterval(() => { process.stdout.write(`tick-${++i}\\n`); }, 5); setTimeout(() => clearInterval(t), 10000);'
        const abortCmd = PS.has(sh()) ? `& ${bin} -e ${evalarg(abortScript)}` : `${bin} -e ${evalarg(abortScript)}`
        const abortResult = await Effect.runPromise(
          bash.execute(
            {
              command: abortCmd,
            },
            {
              ...ctx,
              abort: controller.signal,
              metadata: (input) =>
                Effect.sync(() => {
                  const out = (input.metadata as { output?: string })?.output
                  if (out !== undefined) {
                    abortUpdates.push(out)
                    if (out.includes("tick-1") && !controller.signal.aborted) {
                      setTimeout(() => controller.abort(), 30)
                    }
                  }
                }),
            },
          ),
        )
        expect(abortResult.output).toContain("User aborted the command")
        // Once output fiber is interrupted before metadataFlusher finishes, no trailing chunk can
        // appear in returned metadata.output that was missed by the last streamed ctx.metadata.
        expect(abortUpdates.at(-1)).toBe(abortResult.metadata.output)

        // 2. Timeout case: emit chunks within throttle window right before timeout fires.
        const timeoutUpdates: string[] = []
        const timeoutScript =
          'process.stdout.write("before-timeout-1\\n"); setTimeout(() => process.stdout.write("before-timeout-2\\n"), 40); setTimeout(() => {}, 10000);'
        const timeoutCmd = PS.has(sh())
          ? `& ${bin} -e ${evalarg(timeoutScript)}`
          : `${bin} -e ${evalarg(timeoutScript)}`
        const timeoutResult = Effect.runPromise(
          bash.execute(
            {
              command: timeoutCmd,
              timeout: 250,
            },
            {
              ...ctx,
              metadata: (input) =>
                Effect.sync(() => {
                  const out = (input.metadata as { output?: string })?.output
                  if (out !== undefined) timeoutUpdates.push(out)
                }),
            },
          ),
        )
        await expect(timeoutResult).rejects.toBeInstanceOf(ToolResultError)
        await expect(timeoutResult).rejects.toThrow("exceeding timeout 250 ms")
        expect(timeoutUpdates.at(-1)).toContain("before-timeout-2")
        await expect(timeoutResult).rejects.toMatchObject({
          toolResultMetadata: { output: timeoutUpdates.at(-1), exit: 124, timedOut: true, timeoutMs: 250 },
        })
      },
    })
  }, 15_000)

  test("wakes metadata flusher lazily after spilling to disk and ignores backward Date.now() jumps", async () => {
    await Instance.provide({
      directory: projectRoot,
      fn: async () => {
        const bash = await initBash()
        const updates: string[] = []
        const controller = new AbortController()
        const realDateNow = Date.now
        let jumpBack = false
        // Simulate a 60-second backward NTP wall-clock jump after the first metadata update.
        Date.now = () => (jumpBack ? realDateNow() - 60_000 : realDateNow())

        try {
          // Spill quickly (max_output_tokens = 32 => bytes = 128) and then write a second chunk
          // 25ms later while keeping the process alive until metadata delivers it.
          const script = [
            'process.stdout.write("S".repeat(200) + "\\n");',
            'setTimeout(() => process.stdout.write("AFTER_SPILL_AND_JUMP\\n"), 25);',
            "setTimeout(() => {}, 30000);",
          ].join(" ")
          const command = PS.has(sh()) ? `& ${bin} -e ${evalarg(script)}` : `${bin} -e ${evalarg(script)}`

          const result = await Effect.runPromise(
            bash.execute(
              {
                command,
                max_output_tokens: 32,
              },
              {
                ...ctx,
                abort: controller.signal,
                metadata: (input) =>
                  Effect.sync(() => {
                    const out = (input.metadata as { output?: string })?.output
                    if (out) {
                      updates.push(out)
                      if (out.includes("SSSS")) {
                        jumpBack = true
                      }
                      if (out.includes("AFTER_SPILL_AND_JUMP") && !controller.signal.aborted) {
                        controller.abort()
                      }
                    }
                  }),
              },
            ),
          )

          expect(updates.some((u) => u.includes("AFTER_SPILL_AND_JUMP"))).toBe(true)
          expect(updates.at(-1)).toBe(result.metadata.output)
        } finally {
          Date.now = realDateNow
        }
      },
    })
  }, 15_000)
})
