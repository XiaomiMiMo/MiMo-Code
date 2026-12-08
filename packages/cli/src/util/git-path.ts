/**
 * Undo git's C-style quoting for a path in a diff header / status line.
 *
 * git escapes non-printable bytes and (unless `core.quotepath=false`) non-ASCII
 * bytes as octal. Those escapes describe *bytes*, not UTF-16 code units, so the
 * value is assembled as a byte buffer and decoded as UTF-8 — otherwise a
 * multi-byte path comes out as mojibake.
 */
export function unquoteGitPath(input: string) {
  if (!input.startsWith('"')) return input
  if (!input.endsWith('"')) return input
  const body = input.slice(1, -1)
  const bytes: number[] = []

  for (let i = 0; i < body.length; i++) {
    const char = body[i]!
    if (char !== "\\") {
      bytes.push(...Buffer.from(char, "utf8"))
      continue
    }

    const next = body[i + 1]
    if (!next) {
      bytes.push("\\".charCodeAt(0))
      continue
    }

    if (next >= "0" && next <= "7") {
      const chunk = body.slice(i + 1, i + 4)
      const match = chunk.match(/^[0-7]{1,3}/)
      if (!match) {
        bytes.push(next.charCodeAt(0))
        i++
        continue
      }
      bytes.push(parseInt(match[0], 8))
      i += match[0].length
      continue
    }

    const escaped =
      next === "a"
        ? "\x07"
        : next === "b"
          ? "\b"
          : next === "f"
            ? "\f"
            : next === "n"
              ? "\n"
              : next === "r"
                ? "\r"
                : next === "t"
                  ? "\t"
                  : next === "v"
                    ? "\v"
                    : next === "\\" || next === '"'
                      ? next
                      : undefined

    bytes.push(...Buffer.from(escaped ?? next, "utf8"))
    i++
  }

  return Buffer.from(bytes).toString("utf8")
}
