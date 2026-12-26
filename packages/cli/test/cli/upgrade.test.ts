import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

function upgrade(binary: string, args: { method?: string; target?: string } = {}) {
  const child = Bun.spawnSync({
    cmd: [
      process.execPath,
      "--eval",
      `import { UpgradeCommand } from "./src/cli/cmd/upgrade"
       process.execPath = ${JSON.stringify(binary)}
       await UpgradeCommand.handler(${JSON.stringify(args)})
       process.exit()`,
    ],
    cwd: path.resolve(import.meta.dir, "../.."),
    env: { ...process.env, PATH: "" },
    stdin: "ignore",
    timeout: 20_000,
  })
  const output = child.stdout.toString() + child.stderr.toString()
  expect(output).not.toContain("Install anyways?")
  return { code: child.exitCode, output }
}

test("unknown installs fail without prompting when stdin is not a TTY", () => {
  const result = upgrade("/tmp/example/Cellar/other/1.0.0/bin/mimo")
  expect(result.code, result.output).toBe(1)
  expect(result.output).toContain("--method")
})

test.skipIf(process.platform === "win32")("a symlink to the Homebrew formula points to brew upgrade", async () => {
  await using tmp = await tmpdir()
  const binary = path.join(tmp.path, "Cellar/mimo-code/1.0.0/bin/mimo")
  await Bun.write(binary, "")
  const link = path.join(tmp.path, "mimo")
  await fs.symlink(binary, link)
  const result = upgrade(link)
  expect(result.code, result.output).toBe(0)
  expect(result.output).toContain("brew upgrade mimo-code")
})

test("an explicit method overrides Homebrew detection", () => {
  const result = upgrade("/tmp/example/Cellar/mimo-code/1.0.0/bin/mimo", { method: "npm", target: "local" })
  expect(result.code, result.output).toBe(0)
  expect(result.output).toContain("already installed")
  expect(result.output).not.toContain("brew upgrade")
})

test("an explicit Homebrew upgrade rejects a specific version", () => {
  const result = upgrade("/tmp/example/bin/mimo", { method: "brew", target: "1.2.3" })
  expect(result.code, result.output).toBe(1)
  expect(result.output).toContain("specific version")
  expect(result.output).toContain("brew upgrade mimo-code")
})
