import type { AssistantMessage, Part, Provider, UserMessage } from "@mimo-ai/sdk/v2"
import { Locale } from "@/util"
import * as Model from "./model"

export type TranscriptOptions = {
  thinking: boolean
  toolDetails: boolean
  assistantMetadata: boolean
  providers?: Provider[]
}

export type SessionInfo = {
  id: string
  title: string
  time: {
    created: number
    updated: number
  }
}

export type MessageWithParts = {
  info: UserMessage | AssistantMessage
  parts: Part[]
}

export function formatTranscript(
  session: SessionInfo,
  messages: MessageWithParts[],
  options: TranscriptOptions,
): string {
  const providers = Model.index(options.providers)
  let transcript = `# ${session.title}\n\n`
  transcript += `**Session ID:** ${session.id}\n`
  transcript += `**Created:** ${new Date(session.time.created).toLocaleString()}\n`
  transcript += `**Updated:** ${new Date(session.time.updated).toLocaleString()}\n\n`
  transcript += `---\n\n`

  for (const msg of messages) {
    transcript += formatMessage(msg.info, msg.parts, options, providers)
    transcript += `---\n\n`
  }

  return transcript
}

export function formatMessage(
  msg: UserMessage | AssistantMessage,
  parts: Part[],
  options: TranscriptOptions,
  providers?: Provider[] | ReadonlyMap<string, Provider>,
): string {
  let result = ""

  if (msg.role === "user") {
    result += `## User\n\n`
  } else {
    result += formatAssistantHeader(msg, options.assistantMetadata, providers ?? options.providers)
  }

  for (const part of parts) {
    result += formatPart(part, options)
  }

  return result
}

export function formatAssistantHeader(
  msg: AssistantMessage,
  includeMetadata: boolean,
  providers?: Provider[] | ReadonlyMap<string, Provider>,
): string {
  if (!includeMetadata) {
    return `## Assistant\n\n`
  }

  const duration =
    msg.time.completed && msg.time.created ? ((msg.time.completed - msg.time.created) / 1000).toFixed(1) + "s" : ""

  const modelName = Model.name(providers, msg.providerID, msg.modelID)

  return `## Assistant (${Locale.titlecase(msg.agent)} · ${modelName}${duration ? ` · ${duration}` : ""})\n\n`
}

function fenceToolText(text: string): string {
  let fenceLength = 3
  // Only standalone backtick runs can close the surrounding Markdown fence.
  for (const [, closingFence] of text.matchAll(/^ {0,3}(`{3,})[ \t]*$/gm)) {
    fenceLength = Math.max(fenceLength, closingFence.length + 1)
  }
  const fence = "`".repeat(fenceLength)
  return [fence, text, fence].join("\n")
}

export function formatPart(part: Part, options: TranscriptOptions): string {
  if (part.type === "text" && !part.synthetic) {
    return `${part.text}\n\n`
  }

  // Cron-fired synthetic prompts: surface in the exported markdown as a
  // distinct line so downstream readers see fire history. Use the canonical
  // `metadata.origin.firedAt` ISO timestamp; never parse the prefix.
  if (part.type === "text" && part.synthetic) {
    const origin = (part.metadata as { origin?: { kind?: string; firedAt?: string } } | undefined)?.origin
    if (origin?.kind === "cron" && origin.firedAt) {
      const body = part.text.replace(/^\[cron fire @ [^\]]+\]\s*/, "")
      return `_🕒 cron fire @ ${origin.firedAt} — ${body}_\n\n`
    }
  }

  if (part.type === "reasoning") {
    if (options.thinking) {
      return `_Thinking:_\n\n${part.text}\n\n`
    }
    return ""
  }

  if (part.type === "tool") {
    let result = `**Tool: ${part.tool}**\n`
    if (options.toolDetails && part.state.input) {
      result += `\n**Input:**\n\`\`\`json\n${JSON.stringify(part.state.input, null, 2)}\n\`\`\`\n`
    }
    if (options.toolDetails && part.state.status === "completed" && part.state.output) {
      result += `\n**Output:**\n${fenceToolText(part.state.output)}\n`
    }
    if (options.toolDetails && part.state.status === "error" && part.state.error) {
      result += `\n**Error:**\n${fenceToolText(part.state.error)}\n`
    }
    result += `\n`
    return result
  }

  return ""
}
