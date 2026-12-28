import { expect, test } from "bun:test"
import { isBashInspection } from "../../src/tool/bash-inspection"

test.each([
  "pwd",
  "cd ./src && cat example.ts",
  "ls -la && wc -l a b",
  "grep -n 'needle' file | head -20",
  "grep -n 'class A\\|class B' example.ts | head -20",
  'grep -E "first name|last name" file',
  'grep "a\\"b" file && cat "other file"',
  "grep 'a; b' example.txt | wc -l",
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
  'grep "unclosed\\" file; echo change',
  "grep 'a' file | head; echo change",
  "grep '\\w+' file && sed -n '1e touch marker' file",
  'grep "a$(echo change)b" file',
  "cat file\\ name",
  "grep 'one\ntwo' file",
  "cat 'file'&&'write' other",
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
