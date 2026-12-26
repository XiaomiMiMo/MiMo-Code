import type { ActorPostStopInput, Hooks, PluginInput } from "@mimo-ai/plugin"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { isMemoryWriteEnabled, type MemoryWriteConfig } from "../memory/write-gate"
import { progressPath } from "../session/checkpoint-paths"
import { parseWrittenAt } from "../session/checkpoint-progress-reconcile"
import { SessionID } from "../session/schema"
import { TaskID } from "../task/schema"
import { redactPlugin } from "../tool/bash_token_efficient_pipeline"
import { Log } from "../util"
import * as Lock from "../util/lock"

const log = Log.create({ service: "plugin.subagent-progress-checker" })
const redact = redactPlugin()

function block(text: string) {
  const safe = redact.apply(text, {})
  let width = 3
  for (const match of safe.matchAll(/`{3,}/g)) width = Math.max(width, match[0].length + 1)
  const fence = "`".repeat(width)
  return [fence, safe, fence].join("\n")
}

async function journal(input: ActorPostStopInput) {
  // Load the session layer only after plugin initialization. A spawn has its own actor ID.
  const { MessageV2 } = await import("../session/message-v2")
  const files = new Set<string>()
  const commands: string[] = []
  let result = input.finalText
  function record(tool: string, args: unknown, metadata?: Record<string, unknown>) {
    if (!args || typeof args !== "object") return
    if ((tool === "bash" || tool === "exec_command") && "command" in args && typeof args.command === "string") {
      commands.push(block(args.command))
    }
    if ("file_path" in args && typeof args.file_path === "string") files.add(`${tool} ${args.file_path}`)
    if (tool === "apply_patch" && Array.isArray(metadata?.files)) {
      for (const file of metadata.files) {
        if (typeof file?.filePath === "string") files.add(`apply_patch ${file.filePath}`)
      }
    }
  }

  // The stream is newest first. Keep commands in execution order without retaining tool output.
  const messages = MessageV2.stream(SessionID.make(input.sessionID), { agentID: input.actorID })
  for (const { info, parts } of messages) {
    if (info.role !== "assistant") continue
    if (result == null && info.structured != null) result = JSON.stringify(info.structured)
    for (const part of parts.toReversed()) {
      if (part.type !== "tool" || part.state.status === "pending") continue
      if (part.tool === "exec") {
        const { viewExecSubtools } = await import("../tool/tool-script")
        for (const child of viewExecSubtools(part.state.metadata).reverse()) {
          if (child.state.status === "completed") record(child.tool, child.state.input, child.state.metadata)
        }
      } else if (part.state.status === "completed") {
        record(part.tool, part.state.input, part.state.metadata)
      }
    }
  }
  return [
    "## §1 Task identity",
    `- task_id: ${input.task_id}`,
    `- actor: ${input.actorID}`,
    "## §2 Subagent intent",
    block(input.description || input.task),
    "## §3 Files and code sections",
    block([...files].reverse().join("\n") || "(none recorded)"),
    "## §4 Verbatim commands",
    commands.reverse().join("\n") || "(none recorded)",
    "## §5 Outcome and discoveries",
    block(result || "(no result reported)"),
  ].join("\n")
}

async function save(file: string, entry: string) {
  using lock = await Lock.write(file)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const previous = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return ""
    throw error
  })
  const body = previous.replace(/^---\nwritten-at: \d+\n---\n/, "")
  if (parseWrittenAt(previous) != null && body.endsWith(entry + "\n")) return
  const now = Math.max(Date.now(), (parseWrittenAt(previous) ?? 0) + 1)
  const temp = file + "." + randomUUID()
  try {
    await fs.writeFile(temp, `---\nwritten-at: ${now}\n---\n${body ? body + "\n" : ""}${entry}\n`, { mode: 0o600 })
    await fs.rename(temp, file)
  } finally {
    await fs.rm(temp, { force: true })
  }
}

export async function SubagentProgressCheckerPlugin({ client }: PluginInput): Promise<Hooks> {
  return {
    "actor.postStop": {
      matcher: {
        agentType: { excludeOnly: ["checkpoint-writer", "title", "summary", "dream", "distill", "compaction", "main"] },
      },
      run: async (input) => {
        // Other hooks can re-enter. Capture only the original delivery, never their housekeeping turns.
        if (
          input.iteration !== 0 ||
          input.canWrite === false ||
          !input.task_id ||
          !TaskID.safeParse(input.task_id).success
        )
          return
        try {
          const config = await client.config.get()
          if (!config.data || !isMemoryWriteEnabled(config.data as MemoryWriteConfig)) return
          const session = SessionID.make(input.parentSessionID ?? input.sessionID)
          await save(progressPath(session, input.task_id), await journal(input))
        } catch (error) {
          log.warn("Could not record task progress", { actorID: input.actorID, error })
        }
      },
    },
  }
}
