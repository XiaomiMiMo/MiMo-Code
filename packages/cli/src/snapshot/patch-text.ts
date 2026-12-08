// Patch text for snapshot summaries is produced by git itself. Recomputing the
// hunks in JS (jsdiff + `context: MAX_SAFE_INTEGER`) is quadratic on large
// near-total rewrites — a lockfile that switched line endings is a 28k-line
// "everything changed" input — and used to block the shared event loop for
// minutes. git's own diff is a C implementation with heuristics and runs in a
// child process, so the process stays responsive even for huge files.

import { pathTokens, unquoteGitPath } from "../util/git-path"

export const MAX_PATCH_CONTEXT = 1_000_000

// Flags that keep `git diff` output stable regardless of user config and
// .gitattributes, so the per-file sections can be matched back onto the
// numstat rows.
export const PATCH_DIFF_FLAGS = [
  "--no-ext-diff",
  "--no-renames",
  "--no-color",
  // diff.relative=true would drop the directory prefixes and break matching.
  "--no-relative",
  // diff.*.textconv must not run external converters over binary files.
  "--no-textconv",
  // diff.submodule=diff would emit nested `diff --git` sections.
  "--submodule=short",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  `--unified=${MAX_PATCH_CONTEXT}`,
]

const pathOf = (token: string | undefined, prefix: "a/" | "b/") => {
  if (!token) return undefined
  const raw = unquoteGitPath(token)
  if (raw === "/dev/null" || !raw.startsWith(prefix)) return undefined
  return raw.slice(prefix.length)
}

const pathName = (line: string, prefix: "a/" | "b/") => pathOf(pathTokens(line.slice(4).replace(/\t$/, ""))[0], prefix)

// `diff --git a/x b/x` — of the two halves one is `a/<path>` and the other
// `b/<path>`; with renames off they name the same file, so require it. The
// tokens are parsed like git quotes them (spaces, tabs, quotes).
const headerName = (line: string) => {
  if (!line.startsWith("diff --git ")) return undefined
  const [left, right] = pathTokens(line.slice("diff --git ".length))
  const a = pathOf(left, "a/")
  const b = pathOf(right, "b/")
  return a && a === b ? a : undefined
}

// Binary sections carry no `---`/`+++` headers, only this line. Either side may
// be /dev/null when the file is being added or deleted.
const binaryName = (line: string) => {
  if (!line.startsWith("Binary files ")) return undefined
  // <a> and <b> differ
  const tokens = pathTokens(line.slice("Binary files ".length))
  if (tokens[1] !== "and" || tokens[3] !== "differ") return undefined
  const left = tokens[0]
  const right = tokens[2]
  const a = pathOf(left, "a/") ?? pathOf(right, "b/")
  const b = pathOf(right, "b/") ?? pathOf(left, "a/")
  return a && a === b ? a : undefined
}

const section = (input: string[]) => {
  const lines = [...input]
  while (lines.length && lines[lines.length - 1] === "") lines.pop()
  if (!lines.length) return undefined

  // Only the lines before the first hunk header can be file headers: a body
  // line reading `-- comment` shows up as `--- comment` and must not be
  // mistaken for one.
  const hunk = lines.findIndex((line) => line.startsWith("@@"))
  const end = hunk >= 0 ? hunk : lines.length
  const minus = lines.findIndex((line, i) => i < end && line.startsWith("--- "))
  const plus = lines.findIndex((line, i) => i < end && line.startsWith("+++ "))

  const file =
    (plus >= 0 ? pathName(lines[plus]!, "b/") : undefined) ??
    (minus >= 0 ? pathName(lines[minus]!, "a/") : undefined) ??
    binaryName(lines.find((line) => line.startsWith("Binary files ")) ?? "") ??
    headerName(lines[0] ?? "")
  if (!file) return undefined

  if (lines.some((line) => line.startsWith("Binary files ") || line.startsWith("GIT binary patch"))) {
    return { file, patch: "" }
  }

  const start = minus >= 0 ? minus : plus
  if (start < 0 || hunk < 0) return { file, patch: "" }

  const out = lines.slice(start)
  if (minus >= 0) out[minus - start] = `--- ${file}`
  if (plus >= 0) out[plus - start] = `+++ ${file}`
  return { file, patch: out.join("\n") }
}

/**
 * Patch text for a file that has no previous version (new/untracked file).
 * A whole-file insertion needs no diff algorithm — every line is a `+` — so
 * this stays linear even for very large files.
 */
export function insertionPatch(file: string, text: string): string {
  if (!text) return ""
  const lines = text.split("\n")
  const trailing = text.endsWith("\n")
  if (trailing) lines.pop()
  if (!lines.length) return ""
  return [
    `--- ${file}`,
    `+++ ${file}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
    ...(trailing ? [] : ["\\ No newline at end of file"]),
  ].join("\n")
}

/**
 * Split a multi-file `git diff <from> <to> -- .` into per-file patch text in
 * the shape the session summary exposes: `--- <file>` / `+++ <file>` headers
 * followed by hunks, with `/dev/null` replaced by the file name. Mode-only and
 * binary changes map to an empty patch.
 */
export function splitDiffSections(text: string): Map<string, string> {
  const out = new Map<string, string>()
  let lines: string[] | undefined

  const flush = () => {
    if (!lines) return
    const parsed = section(lines)
    lines = undefined
    if (parsed) out.set(parsed.file, parsed.patch)
  }

  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush()
      // Keep the header: it is the only place a headerless (binary or
      // mode-only) section names its file.
      lines = [line]
      continue
    }
    lines?.push(line)
  }
  flush()

  return out
}
