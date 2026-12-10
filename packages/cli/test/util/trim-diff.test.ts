import { describe, expect, test } from "bun:test"
import { createTwoFilesPatch } from "diff"
import { trimDiff } from "../../src/util/trim-diff"

const block = (indent: string, changed: string) =>
  ["a", "b", changed, "d", "e"].map((value) => `${indent}const ${value} = 1`).join("\n") + "\n"

describe("util.trimDiff", () => {
  test("strips the indentation shared by every hunk line of a file", () => {
    const diff = createTwoFilesPatch("f.ts", "f.ts", block("    ", "c"), block("    ", "z"))
    expect(trimDiff(diff)).toBe(
      [
        "Index: f.ts",
        "===================================================================",
        "--- f.ts",
        "+++ f.ts",
        "@@ -1,5 +1,5 @@",
        " const a = 1",
        " const b = 1",
        "-const c = 1",
        "+const z = 1",
        " const d = 1",
        " const e = 1",
        "",
      ].join("\n"),
    )
  })

  test("leaves a hunk that touches column zero unchanged", () => {
    const before = "function f() {\n  return 1\n}\n"
    const diff = createTwoFilesPatch("f.ts", "f.ts", before, before.replace("1", "2"))
    expect(trimDiff(diff)).toBe(diff)
  })

  test("trims each file of a multi-file patch independently", () => {
    const deep = createTwoFilesPatch("deep.ts", "deep.ts", block("        ", "c"), block("        ", "z"))
    const shallow = createTwoFilesPatch("shallow.ts", "shallow.ts", block("  ", "c"), block("  ", "z"))
    const flat = createTwoFilesPatch("flat.ts", "flat.ts", block("", "c"), block("", "z"))
    const combined = [deep, shallow, flat].join("\n") + "\n"

    expect(trimDiff(combined)).toBe([trimDiff(deep), trimDiff(shallow), flat].join("\n") + "\n")
    expect(trimDiff(deep)).toContain("\n-const c = 1\n+const z = 1\n")
    expect(trimDiff(shallow)).toContain("\n-const c = 1\n+const z = 1\n")
  })

  test("returns text without hunk lines unchanged", () => {
    expect(trimDiff("")).toBe("")
    expect(trimDiff("Wrote file successfully.")).toBe("Wrote file successfully.")
  })

  test("trims concatenated standard git unified patches independently per file section", () => {
    const patch = [
      "diff --git a/deep.ts b/deep.ts",
      "index 1111111..2222222 100644",
      "--- a/deep.ts",
      "+++ b/deep.ts",
      "@@ -1,2 +1,2 @@",
      "       const keep = 1",
      "-      const before = 2",
      "+      const after = 3",
      "diff --git a/shallow.ts b/shallow.ts",
      "index 3333333..4444444 100644",
      "--- a/shallow.ts",
      "+++ b/shallow.ts",
      "@@ -1,2 +1,2 @@",
      " \tconst keep = 1",
      "-\tconst before = 2",
      "+\tconst after = 3",
      "Index: jsdiff.ts",
      "===================================================================",
      "--- jsdiff.ts",
      "+++ jsdiff.ts",
      "@@ -1,2 +1,2 @@",
      "    const keep = 1",
      "-   const before = 2",
      "+   const after = 3",
      "",
    ].join("\n")

    expect(trimDiff(patch)).toBe(
      [
        "diff --git a/deep.ts b/deep.ts",
        "index 1111111..2222222 100644",
        "--- a/deep.ts",
        "+++ b/deep.ts",
        "@@ -1,2 +1,2 @@",
        " const keep = 1",
        "-const before = 2",
        "+const after = 3",
        "diff --git a/shallow.ts b/shallow.ts",
        "index 3333333..4444444 100644",
        "--- a/shallow.ts",
        "+++ b/shallow.ts",
        "@@ -1,2 +1,2 @@",
        " const keep = 1",
        "-const before = 2",
        "+const after = 3",
        "Index: jsdiff.ts",
        "===================================================================",
        "--- jsdiff.ts",
        "+++ jsdiff.ts",
        "@@ -1,2 +1,2 @@",
        " const keep = 1",
        "-const before = 2",
        "+const after = 3",
        "",
      ].join("\n"),
    )
  })

  test("treats +++ and --- payload lines inside hunks as content rather than headers", () => {
    const unindentedDeleted = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,2 +1,2 @@",
      "     indented()",
      "---decrementAtColZero",
      "+    replacement()",
    ].join("\n")
    expect(trimDiff(unindentedDeleted)).toBe(unindentedDeleted)

    const unindentedAdded = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,2 +1,2 @@",
      "     indented()",
      "-    oldCall()",
      "+++incrementAtColZero",
    ].join("\n")
    expect(trimDiff(unindentedAdded)).toBe(unindentedAdded)

    const indentedMarkers = [
      "diff --git a/a.sql b/a.sql",
      "--- a/a.sql",
      "+++ b/a.sql",
      "@@ -1,2 +1,2 @@",
      "     SELECT 1;",
      "-    -- old sql comment",
      "+    ++counter",
    ].join("\n")
    expect(trimDiff(indentedMarkers)).toBe(
      [
        "diff --git a/a.sql b/a.sql",
        "--- a/a.sql",
        "+++ b/a.sql",
        "@@ -1,2 +1,2 @@",
        " SELECT 1;",
        "--- old sql comment",
        "+++counter",
      ].join("\n"),
    )
  })

  test("preserves CRLF line endings and no-newline markers", () => {
    const crlf = [
      "diff --git a/x.ts b/x.ts",
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1,3 +1,3 @@",
      "    const a = 1",
      " ",
      "-   const b = 2",
      "+   const b = 3",
      "\\ No newline at end of file",
      "",
    ].join("\r\n")

    expect(trimDiff(crlf)).toBe(
      [
        "diff --git a/x.ts b/x.ts",
        "--- a/x.ts",
        "+++ b/x.ts",
        "@@ -1,3 +1,3 @@",
        " const a = 1",
        " ",
        "-const b = 2",
        "+const b = 3",
        "\\ No newline at end of file",
        "",
      ].join("\r\n"),
    )
  })
})
