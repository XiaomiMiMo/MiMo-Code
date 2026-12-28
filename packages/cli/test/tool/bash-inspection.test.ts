import { expect, test } from "bun:test"
import { isBashInspection } from "../../src/tool/bash-inspection"

test.each([
  "pwd",
  "cd ./src && cat example.ts",
  "ls -la && wc -l a b",
  "grep -n 'needle' file | head -20",
  "sed -n '3,7p' file\ncat other",
])("recognizes a literal inspection: %s", (command) => {
  expect(isBashInspection(command, "bash")).toBe(true)
})

test.each([
  "",
  "cat > output",
  "ls && echo change",
  "sed -n '1w out' file",
  "sed -n 1p -i file",
  "ls; cat $(touch marker)",
  "cat `touch marker`",
  "wc -l <(echo input)",
  "cat file &",
  "cat a || ls",
  "cat a\nrm b",
  "head ${path}",
  "grep 'unterminated file",
  "cd .; cat file",
  "find . -delete",
  "rg --pre script pattern",
  "ls > file | head",
  "cat file # raw",
  "cat a\0b",
])("treats unrecognized shell syntax as a barrier: %s", (command) => {
  expect(isBashInspection(command, "bash")).toBe(false)
})

test("does not infer inspections for alternate command languages or invalid inputs", () => {
  expect(isBashInspection("cat file", "pwsh")).toBe(false)
  expect(isBashInspection("ls", "cmd")).toBe(false)
  expect(isBashInspection(null, "bash")).toBe(false)
  expect(isBashInspection("cat " + "a".repeat(4096), "bash")).toBe(false)
})
