import { expect, spyOn, test } from "bun:test"
import * as prompts from "@clack/prompts"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { UpgradeCommand } from "../../src/cli/cmd/upgrade"
import { UI } from "../../src/cli/ui"
import { AppRuntime } from "../../src/effect/app-runtime"
import { Installation } from "../../src/installation"
import { InstallationVersion } from "../../src/installation/version"
import { tmpdir } from "../fixture/fixture"

async function runUpgrade(
  binary: string,
  args: { method?: Installation.Method; target?: string } = {},
  service?: Partial<Installation.Interface>,
) {
  const prevExecPath = process.execPath
  const prevExitCode = process.exitCode
  const prevPath = process.env.PATH
  const prevIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY")
  const lines: string[] = []

  const spies: Array<{ mockRestore(): void }> = [
    spyOn(UI, "empty").mockImplementation(() => {}),
    spyOn(UI, "println").mockImplementation(() => {}),
    spyOn(prompts, "intro").mockImplementation((msg) => {
      if (msg) lines.push(String(msg))
    }),
    spyOn(prompts, "outro").mockImplementation((msg) => {
      if (msg) lines.push(String(msg))
    }),
    spyOn(prompts, "cancel").mockImplementation((msg) => {
      if (msg) lines.push(String(msg))
    }),
    spyOn(prompts.log, "error").mockImplementation((msg) => {
      lines.push(String(msg))
    }),
    spyOn(prompts.log, "info").mockImplementation((msg) => {
      lines.push(String(msg))
    }),
    spyOn(prompts.log, "warn").mockImplementation((msg) => {
      lines.push(String(msg))
    }),
  ]
  const selectSpy = spyOn(prompts, "select").mockImplementation(() => {
    throw new Error("unexpected interactive prompt")
  })
  spies.push(selectSpy)

  if (service) {
    const fakeService: Installation.Interface = {
      info: () => Effect.die(new Error("unexpected info()")),
      method: () => Effect.die(new Error("unexpected method()")),
      latest: () => Effect.die(new Error("unexpected latest()")),
      upgrade: () => Effect.die(new Error("unexpected upgrade()")),
      ...service,
    }
    spies.push(
      spyOn(AppRuntime, "runPromise").mockImplementation(((effect: Effect.Effect<unknown, unknown, unknown>) =>
        Effect.runPromise(
          Effect.provideService(
            effect as Effect.Effect<unknown, unknown, Installation.Service>,
            Installation.Service,
            fakeService,
          ),
        )) as typeof AppRuntime.runPromise),
    )
  }

  try {
    process.execPath = binary
    process.exitCode = 0
    process.env.PATH = ""
    Object.defineProperty(process.stdin, "isTTY", {
      value: false,
      configurable: true,
    })
    await UpgradeCommand.handler(args)
    return {
      code: process.exitCode ?? 0,
      output: lines.join("\n"),
      selectCalls: selectSpy.mock.calls.length,
    }
  } finally {
    for (const spy of spies) spy.mockRestore()
    process.execPath = prevExecPath
    process.exitCode = prevExitCode ?? 0
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    if (prevIsTTY) Object.defineProperty(process.stdin, "isTTY", prevIsTTY)
    else delete (process.stdin as { isTTY?: boolean }).isTTY
  }
}

test("unknown installs fail without prompting when stdin is not a TTY", async () => {
  const result = await runUpgrade("/tmp/example/Cellar/other/1.0.0/bin/mimo", {}, {
    method: () => Effect.succeed("unknown"),
  })
  expect(result.selectCalls).toBe(0)
  expect(result.code, result.output).toBe(1)
  expect(result.output).toContain("--method")
})

test.skipIf(process.platform === "win32")(
  "a symlink to the Homebrew formula points to brew upgrade",
  async () => {
    await using tmp = await tmpdir()
    const binary = path.join(tmp.path, "Cellar/mimo-code/1.0.0/bin/mimo")
    await Bun.write(binary, "")
    const link = path.join(tmp.path, "mimo")
    await fs.symlink(binary, link)
    const result = await runUpgrade(link)
    expect(result.selectCalls).toBe(0)
    expect(result.code, result.output).toBe(0)
    expect(result.output).toContain("brew upgrade mimo-code")
  },
)

test("an explicit method overrides Homebrew detection", async () => {
  const result = await runUpgrade("/tmp/example/Cellar/mimo-code/1.0.0/bin/mimo", {
    method: "npm",
    target: InstallationVersion,
  })
  expect(result.selectCalls).toBe(0)
  expect(result.code, result.output).toBe(0)
  expect(result.output).toContain("already installed")
  expect(result.output).not.toContain("brew upgrade")
})

test("an explicit Homebrew upgrade rejects a specific version", async () => {
  const result = await runUpgrade("/tmp/example/bin/mimo", { method: "brew", target: "1.2.3" })
  expect(result.selectCalls).toBe(0)
  expect(result.code, result.output).toBe(1)
  expect(result.output).toContain("specific version")
  expect(result.output).toContain("brew upgrade mimo-code")
})

test("an explicit method without target forwards the method to latest lookup", async () => {
  const latestMethods: Array<Installation.Method | undefined> = []
  const result = await runUpgrade(
    "/tmp/example/Cellar/mimo-code/1.0.0/bin/mimo",
    { method: "npm" },
    {
      latest: (method) => {
        latestMethods.push(method)
        return Effect.succeed(InstallationVersion)
      },
    },
  )
  expect(latestMethods).toEqual(["npm"])
  expect(result.selectCalls).toBe(0)
  expect(result.code, result.output).toBe(0)
  expect(result.output).toContain("already installed")
})
