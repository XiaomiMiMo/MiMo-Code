import { expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { ImportCommand } from "../../src/cli/cmd/import"
import { tmpdir } from "../fixture/fixture"

test.each([
  { name: "missing JSON file", content: undefined, message: "File not found" },
  { name: "malformed JSON file", content: "{", message: "Invalid JSON" },
])("CLI import rejects a $name with a non-zero exit code", async ({ content, message }) => {
  await using tmp = await tmpdir()
  const file = join(tmp.path, "session.json")
  if (content !== undefined) await Bun.write(file, content)
  const previous = process.exitCode
  process.exitCode = 0
  const written: string[] = []
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    written.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
    return true
  })
  try {
    await ImportCommand.handler({ file } as Parameters<typeof ImportCommand.handler>[0])
    expect(process.exitCode).toBe(1)
    expect(written.join("")).toContain(message)
  } finally {
    stderr.mockRestore()
    process.exitCode = previous
  }
})
