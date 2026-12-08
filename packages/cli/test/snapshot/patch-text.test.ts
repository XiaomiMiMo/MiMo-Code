import { test, expect } from "bun:test"
import { insertionPatch, parseSection, splitDiffSections } from "../../src/snapshot/patch-text"
import { unquoteGitPath } from "../../src/util/git-path"

// [TP-R11-06] Native git patch text keeps the per-file patch shape the session
// summary exposes (`--- <file>` / `+++ <file>` / hunks), for every change kind.

test("splitDiffSections keeps modified file patches in summary shape", () => {
  const text = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,2 @@",
    "-before",
    "+after",
    " tail",
    "",
  ].join("\n")

  const patches = splitDiffSections(text)
  expect(patches.get("src/a.ts")).toBe(
    ["--- src/a.ts", "+++ src/a.ts", "@@ -1,2 +1,2 @@", "-before", "+after", " tail"].join("\n"),
  )
})

test("splitDiffSections rewrites /dev/null to the file name", () => {
  const added = [
    "diff --git a/new.txt b/new.txt",
    "new file mode 100644",
    "index 0000000..3333333",
    "--- /dev/null",
    "+++ b/new.txt",
    "@@ -0,0 +1 @@",
    "+hello",
  ].join("\n")
  const deleted = [
    "diff --git a/gone.txt b/gone.txt",
    "deleted file mode 100644",
    "index 4444444..0000000",
    "--- a/gone.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-bye",
  ].join("\n")

  const patches = splitDiffSections(
    `${added}\ndiff --git a/gone.txt b/gone.txt\n${deleted.split("\n").slice(1).join("\n")}`,
  )
  expect(patches.get("new.txt")).toContain("--- new.txt")
  expect(patches.get("new.txt")).not.toContain("/dev/null")
  expect(patches.get("gone.txt")).toContain("+++ gone.txt")
  expect(patches.get("gone.txt")).not.toContain("/dev/null")
})

test("splitDiffSections maps binary changes to an empty patch", () => {
  const text = [
    "diff --git a/img.png b/img.png",
    "index 5555555..6666666 100644",
    "Binary files a/img.png and b/img.png differ",
    "diff --git a/run.sh b/run.sh",
    "old mode 100644",
    "new mode 100755",
  ].join("\n")

  const patches = splitDiffSections(text)
  expect(patches.get("img.png")).toBe("")
  expect(patches.get("run.sh")).toBe("")
})

test("splitDiffSections keeps paths with spaces and drops the diff header", () => {
  // Real git output: spaces are not quoted, only a trailing tab is appended.
  const text = [
    "diff --git a/my file.txt b/my file.txt",
    "index 7777777..8888888 100644",
    "--- a/my file.txt\t",
    "+++ b/my file.txt\t",
    "@@ -1 +1 @@",
    "-a",
    "+b",
  ].join("\n")

  const patch = splitDiffSections(text).get("my file.txt")
  expect(patch).toBe(["--- my file.txt", "+++ my file.txt", "@@ -1 +1 @@", "-a", "+b"].join("\n"))
  expect(patch).not.toContain("index ")
})

test("splitDiffSections unquotes git-quoted paths", () => {
  const text = [
    'diff --git "a/tab\\tname.txt" "b/tab\\tname.txt"',
    '--- "a/tab\\tname.txt"',
    '+++ "b/tab\\tname.txt"',
    "@@ -1 +1 @@",
    "-a",
    "+b",
  ].join("\n")

  expect(splitDiffSections(text).get("tab\tname.txt")).toContain("+++ tab\tname.txt")
})

test("splitDiffSections never rewrites hunk body lines that look like headers", () => {
  const text = [
    "diff --git a/q.sql b/q.sql",
    "--- a/q.sql",
    "+++ b/q.sql",
    "@@ -1,2 +1,2 @@",
    "--- old comment",
    "+++ new comment",
    " context",
  ].join("\n")

  expect(splitDiffSections(text).get("q.sql")).toBe(
    ["--- q.sql", "+++ q.sql", "@@ -1,2 +1,2 @@", "--- old comment", "+++ new comment", " context"].join("\n"),
  )
})

test("splitDiffSections decodes octal-escaped UTF-8 paths", () => {
  const name = "中文.txt"
  const escaped = [...Buffer.from(name, "utf8")].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("")
  const text = [
    `diff --git "a/${escaped}" "b/${escaped}"`,
    `--- "a/${escaped}"`,
    `+++ "b/${escaped}"`,
    "@@ -1 +1 @@",
    "-a",
    "+b",
  ].join("\n")

  expect(splitDiffSections(text).get(name)).toContain(`+++ ${name}`)
})

test("insertionPatch is linear for a whole new file", () => {
  const text = ["one", "two", "three", ""].join("\n")
  expect(insertionPatch("new.txt", text)).toBe(
    ["--- new.txt", "+++ new.txt", "@@ -0,0 +1,3 @@", "+one", "+two", "+three"].join("\n"),
  )
  expect(insertionPatch("empty.txt", "")).toBe("")
})

test("insertionPatch marks a missing trailing newline", () => {
  expect(insertionPatch("a.txt", "one\ntwo")).toBe(
    ["--- a.txt", "+++ a.txt", "@@ -0,0 +1,2 @@", "+one", "+two", "\\ No newline at end of file"].join("\n"),
  )
})

test("splitDiffSections resolves quoted binary paths", () => {
  const text = [
    'diff --git "a/tab\\tbin.png" "b/tab\\tbin.png"',
    "index 1234567..89abcde 100644",
    'Binary files "a/tab\\tbin.png" and "b/tab\\tbin.png" differ',
  ].join("\n")

  expect(splitDiffSections(text).get("tab\tbin.png")).toBe("")
  // Without the header, binaryName is the only source for the name — this
  // fails if that branch is dead code.
  expect(parseSection(['Binary files "a/tab\\tbin.png" and "b/tab\\tbin.png" differ'])).toEqual({
    file: "tab\tbin.png",
    patch: "",
  })
  expect(parseSection(['Binary files /dev/null and "b/tab\\tbin.png" differ'])).toEqual({
    file: "tab\tbin.png",
    patch: "",
  })
  expect(parseSection(['Binary files "a/tab\\tbin.png" and /dev/null differ'])).toEqual({
    file: "tab\tbin.png",
    patch: "",
  })
})

test("splitDiffSections resolves a binary file that was just added", () => {
  const text = [
    "diff --git a/logo.png b/logo.png",
    "new file mode 100644",
    "index 0000000..89abcde",
    "Binary files /dev/null and b/logo.png differ",
  ].join("\n")

  expect(splitDiffSections(text).get("logo.png")).toBe("")
})

test("splitDiffSections resolves a header path containing a space and a b/ segment", () => {
  const text = ["diff --git a/x b/y.txt b/x b/y.txt", "old mode 100644", "new mode 100755"].join("\n")

  expect(splitDiffSections(text).get("x b/y.txt")).toBe("")
})

test("splitDiffSections resolves binary files whose names contain spaces", () => {
  const modified = [
    "diff --git a/my img.png b/my img.png",
    "index 1234567..89abcde 100644",
    "Binary files a/my img.png and b/my img.png differ",
  ].join("\n")
  const added = [
    "diff --git a/new img.png b/new img.png",
    "new file mode 100644",
    "index 0000000..89abcde",
    "Binary files /dev/null and b/new img.png differ",
  ].join("\n")

  const patches = splitDiffSections(`${modified}\n${added}`)
  expect(patches.get("my img.png")).toBe("")
  expect(patches.get("new img.png")).toBe("")
})

test("unquoteGitPath keeps non-BMP characters intact", () => {
  expect(unquoteGitPath('"a/rocket \\"🚀\\".txt"')).toBe('a/rocket "🚀".txt')
  expect(unquoteGitPath('"a/\\360\\237\\232\\200.txt"')).toBe("a/🚀.txt")
})
