// Scheduling hint only. These commands stay exclusive and use the usual
// permission checks. Unknown syntax is a barrier after a failed command.
const reader = /^(cat|head|ls|wc|grep|pwd)$/
const path = /^[a-zA-Z0-9_./][a-zA-Z0-9_./+-]*$/
const literal = /^(?:[a-zA-Z0-9_./,:+-]+|'[^']*'|"[^"]*")$/
const range = /^(['"]?)\d+(?:,\d+)?p\1$/

export function isBashInspection(command: unknown, shell: string) {
  if (shell !== "bash" && shell !== "zsh" && shell !== "sh") return false
  if (typeof command !== "string" || command.length > 4096) return false
  if (/[^ -~\n\t]|[<>\\$`!]/.test(command)) return false
  const body = command.trim().replace(/^cd[ \t]+[a-zA-Z0-9_./][a-zA-Z0-9_./+-]*[ \t]*(?:&&|\n)/, "")
  return body.split(/&&|[|;\n]/).every((stage) => {
    const [name, ...args] = stage.trim().split(/[ \t]+/)
    if (name === "sed") {
      return args.length >= 3 && args[0] === "-n" && range.test(args[1]) && args.slice(2).every((arg) => path.test(arg))
    }
    return reader.test(name) && args.every((arg) => literal.test(arg))
  })
}
