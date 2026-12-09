/**
 * Undo git's C-style quoting for a path in a diff header / status line.
 *
 * git escapes non-printable bytes and (unless `core.quotepath=false`) non-ASCII
 * bytes as octal. Those escapes describe *bytes*, not UTF-16 code units, so the
 * value is assembled as a byte buffer and decoded as UTF-8 — otherwise a
 * multi-byte path comes out as mojibake. Unescaped runs are encoded as whole
 * slices so surrogate pairs (non-BMP characters) survive.
 */
export function unquoteGitPath(input: string) {
  if (!input.startsWith('"')) return input
  if (!input.endsWith('"')) return input
  const body = input.slice(1, -1)
  const bytes: number[] = []
  const push = (slice: string) => bytes.push(...Buffer.from(slice, "utf8"))

  for (let i = 0; i < body.length; ) {
    const escape = body.indexOf("\\", i)
    if (escape === -1) {
      push(body.slice(i))
      break
    }
    if (escape > i) push(body.slice(i, escape))

    const next = body[escape + 1]
    if (!next) {
      push("\\")
      break
    }

    if (next >= "0" && next <= "7") {
      const match = body.slice(escape + 1, escape + 4).match(/^[0-7]{1,3}/)
      if (!match) {
        push(next)
        i = escape + 2
        continue
      }
      bytes.push(parseInt(match[0], 8))
      i = escape + 1 + match[0].length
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

    push(escaped ?? next)
    i = escape + 2
  }

  return Buffer.from(bytes).toString("utf8")
}

/**
 * Split one git output line into path tokens. git wraps a path in double quotes
 * when it contains a tab, a quote, a backslash or a control byte — spaces are
 * *not* quoted, so a bare path keeps its spaces and must not be split on them.
 * This is only for the lines that hold a single token or a quoted pair; the
 * `<a> … <b>` lines are split at their known separator instead.
 */
export function pathTokens(input: string) {
  const out: string[] = []
  for (let i = 0; i < input.length; ) {
    if (input[i] === " ") {
      i++
      continue
    }
    if (input[i] === '"') {
      let j = i + 1
      while (j < input.length && input[j] !== '"') j += input[j] === "\\" ? 2 : 1
      out.push(input.slice(i, Math.min(j + 1, input.length)))
      i = j + 1
      continue
    }
    const end = input.indexOf(" ", i)
    out.push(input.slice(i, end === -1 ? input.length : end))
    i = end === -1 ? input.length : end
  }
  return out
}
