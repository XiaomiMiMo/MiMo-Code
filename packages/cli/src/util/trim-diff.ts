// Display-only: the result no longer applies to the file, so tools must publish the untrimmed patch.
export function trimDiff(diff: string): string {
  const sections: string[][] = []
  for (const line of diff.split("\n")) {
    if (sections.length === 0 || line.startsWith("Index: ") || line.startsWith("diff --git ")) {
      sections.push([])
    }
    sections.at(-1)!.push(line)
  }
  return sections.flatMap(trimSection).join("\n")
}

function isHunkContentLine(line: string) {
  return line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")
}

function stripCr(line: string) {
  return line.endsWith("\r") ? line.slice(0, -1) : line
}

function trimSection(lines: string[]): string[] {
  const contentFlags = new Array<boolean>(lines.length).fill(false)
  let inHunk = false
  let min = Infinity

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const raw = stripCr(line)
    if (raw.startsWith("@@ ")) {
      inHunk = true
      continue
    }
    if (!inHunk) continue
    if (raw.startsWith("\\")) continue
    if (isHunkContentLine(raw)) {
      contentFlags[i] = true
      const body = raw.slice(1)
      if (body.trim().length > 0) {
        const indent = body.match(/^[ \t]*/)![0].length
        if (indent < min) min = indent
      }
      continue
    }
    if (raw.length > 0) inHunk = false
  }

  if (min === Infinity || min === 0) return lines

  return lines.map((line, i) => {
    if (!contentFlags[i]) return line
    const hasCr = line.endsWith("\r")
    const body = hasCr ? line.slice(1, -1) : line.slice(1)
    return line[0] + body.slice(min) + (hasCr ? "\r" : "")
  })
}
