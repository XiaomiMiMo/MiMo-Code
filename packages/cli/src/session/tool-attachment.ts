import type { Provider } from "@/provider"

export type ToolAttachment = {
  mime: string
  url: string
  filename?: string
}

export type ToolAttachmentRoute = "native" | "synthetic" | "placeholder"

const MAX_ATTACHMENT_NAME_LENGTH = 120
const SAFE_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"])
// The formats the MiMo audio API documents (MP3, WAV, FLAC, M4A, OGG), as the
// MIMEs a mime lookup or sniff yields for them. The stock openai-compatible
// adapter only knows wav/mp3; patches/@ai-sdk%2Fopenai-compatible@2.0.41.patch
// extends its input_audio format map to the rest.
const OPENAI_AUDIO_MIMES = new Set([
  "audio/wav",
  "audio/x-wav",
  "audio/mp3",
  "audio/mpeg",
  "audio/flac",
  "audio/x-flac",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/ogg",
])
// The formats the MiMo video API documents (MP4, MOV, AVI, WMV). The patched
// openai-compatible adapter serializes ANY video/* as `video_url`
// (patches/@ai-sdk%2Fopenai-compatible@2.0.41.patch), so this allowlist is
// what keeps e.g. video/webm from being sent only to fail server-side.
// Mirrors OPENAI_VIDEO_MIMES in src/provider/capability-registry.ts.
const OPENAI_VIDEO_MIMES = new Set(["video/mp4", "video/quicktime", "video/x-msvideo", "video/x-ms-wmv"])
const BEDROCK_TEXT_MIMES = new Set(["text/csv", "text/html", "text/plain", "text/markdown"])
const OPENAI_CHAT_PACKAGES = new Set(["@ai-sdk/openai-compatible"])
const ANTHROPIC_PACKAGES = new Set(["@ai-sdk/anthropic", "@ai-sdk/google-vertex/anthropic"])
const GOOGLE_PACKAGES = new Set(["@ai-sdk/google", "@ai-sdk/google-vertex"])

function isGemini3(model: Provider.Model) {
  // Keep this aligned with @ai-sdk/google's functionResponse.parts gate.
  // Prefixed or case-variant IDs must use synthetic attachments; routing them
  // as native would make the provider serialize binary parts as legacy JSON.
  return model.api.id.startsWith("gemini-3")
}

function isInlineAttachment(attachment: ToolAttachment) {
  return inlineToolAttachment(attachment) !== undefined
}

function isRemoteURL(url: string) {
  return /^https?:\/\//i.test(url)
}

function modelAcceptsMime(model: Provider.Model, mime: string) {
  if (mime.startsWith("image/")) return SAFE_IMAGE_MIMES.has(mime) && model.capabilities.input.image
  if (mime === "application/pdf") return model.capabilities.input.pdf
  if (mime.startsWith("audio/")) return model.capabilities.input.audio
  if (mime.startsWith("video/")) return model.capabilities.input.video
  if (mime.startsWith("text/")) return model.capabilities.input.text
  return false
}

function providerAcceptsSynthetic(model: Provider.Model, attachment: ToolAttachment) {
  const npm = model.api.npm
  const mime = attachment.mime

  if (SAFE_IMAGE_MIMES.has(mime)) return isInlineAttachment(attachment) || isRemoteURL(attachment.url)
  if (mime === "application/pdf") return isInlineAttachment(attachment)
  if (mime.startsWith("audio/")) {
    if (!isInlineAttachment(attachment)) return false
    if (OPENAI_CHAT_PACKAGES.has(npm)) return OPENAI_AUDIO_MIMES.has(mime)
    return GOOGLE_PACKAGES.has(npm)
  }
  // The patched openai-compatible chat adapter serializes inline video as a
  // `video_url` data URL (patches/@ai-sdk%2Fopenai-compatible@2.0.41.patch),
  // narrowed here to the formats the MiMo video API accepts.
  if (mime.startsWith("video/")) {
    if (!isInlineAttachment(attachment)) return false
    if (OPENAI_CHAT_PACKAGES.has(npm)) return OPENAI_VIDEO_MIMES.has(mime)
    return GOOGLE_PACKAGES.has(npm)
  }
  if (mime.startsWith("text/")) {
    if (!isInlineAttachment(attachment)) return false
    if (OPENAI_CHAT_PACKAGES.has(npm) || GOOGLE_PACKAGES.has(npm)) return true
    if (npm === "@ai-sdk/amazon-bedrock") return BEDROCK_TEXT_MIMES.has(mime)
    return ANTHROPIC_PACKAGES.has(npm) && mime === "text/plain"
  }
  return false
}

export function supportsResponsesToolContent(model: Provider.Model, languageProvider?: string) {
  return (
    (model.api.npm === "@ai-sdk/openai" || model.api.npm === "@ai-sdk/azure" || model.api.npm === "@ai-sdk/github-copilot") &&
    languageProvider?.endsWith(".responses") === true
  )
}

function providerAcceptsNative(model: Provider.Model, attachment: ToolAttachment, languageProvider?: string) {
  if (!isInlineAttachment(attachment)) return false
  const npm = model.api.npm
  const mime = attachment.mime

  // Inspect the resolved adapter: the same SDK can serve Chat or Responses.
  if (supportsResponsesToolContent(model, languageProvider)) {
    return SAFE_IMAGE_MIMES.has(mime) || mime === "application/pdf"
  }

  if (ANTHROPIC_PACKAGES.has(npm) || npm === "@ai-sdk/amazon-bedrock") {
    return SAFE_IMAGE_MIMES.has(mime) || mime === "application/pdf"
  }
  if (GOOGLE_PACKAGES.has(npm) && isGemini3(model)) {
    return (
      SAFE_IMAGE_MIMES.has(mime) || mime === "application/pdf" || mime.startsWith("audio/") || mime.startsWith("video/")
    )
  }
  return false
}

export function routeToolAttachment(input: {
  model: Provider.Model
  attachment: ToolAttachment
  allowNative: boolean
  languageProvider?: string
}): ToolAttachmentRoute {
  if (!modelAcceptsMime(input.model, input.attachment.mime)) return "placeholder"
  if (input.allowNative && providerAcceptsNative(input.model, input.attachment, input.languageProvider)) return "native"
  if (providerAcceptsSynthetic(input.model, input.attachment)) return "synthetic"
  return "placeholder"
}

function isBase64CharCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    code === 43 || // +
    code === 47 // /
  )
}

function isValidInlineBase64Payload(url: string, start: number): boolean {
  const len = url.length - start
  if (len <= 0) return false
  let end = url.length
  let pad = 0
  while (pad < 2 && end > start && url.charCodeAt(end - 1) === 61) {
    end--
    pad++
  }
  if (end <= start) return false
  // Full scan for small payloads; O(1) head/tail check for large media to avoid
  // multi-tens-of-ms main-thread regex stalls on multi-MB base64 attachments.
  if (end - start <= 4096) {
    for (let i = start; i < end; i++) {
      if (!isBase64CharCode(url.charCodeAt(i))) return false
    }
    return true
  }
  const sample = 256
  for (let i = start; i < start + sample; i++) {
    if (!isBase64CharCode(url.charCodeAt(i))) return false
  }
  for (let i = end - sample; i < end; i++) {
    if (!isBase64CharCode(url.charCodeAt(i))) return false
  }
  return true
}

export function inlineToolAttachment(attachment: ToolAttachment) {
  const url = attachment.url
  if (url.length < 14 || url.slice(0, 5).toLowerCase() !== "data:") return undefined
  const comma = url.indexOf(",")
  if (comma < 13 || comma > 256) return undefined
  const header = url.slice(5, comma)
  if (header.slice(-7).toLowerCase() !== ";base64") return undefined
  const mime = header.slice(0, -7)
  if (!mime || mime.includes(";")) return undefined
  if (mime.toLowerCase() !== attachment.mime.toLowerCase()) return undefined
  if (!isValidInlineBase64Payload(url, comma + 1)) return undefined
  return {
    data: url.slice(comma + 1),
    mediaType: attachment.mime,
  }
}

function boundedAttachmentName(filename: string) {
  const normalized = filename.trim()
  if (/^data:/i.test(normalized)) {
    const mime = normalized
      .slice(5)
      .split(/[;,]/, 1)[0]
      ?.replace(/[^a-z0-9.+/-]/gi, "")
      .slice(0, 80)
    return mime ? `data URI (${mime})` : "data URI"
  }

  let value = normalized
  try {
    const url = new URL(normalized)
    const segments = url.pathname.split("/").filter(Boolean)
    const tail = segments.at(-1)
    value = tail ? decodeURIComponent(tail) : url.hostname || url.protocol.slice(0, -1)
  } catch {
    value = normalized.split(/[\\/]/).at(-1) ?? normalized
    value = value.split(/[?#]/, 1)[0] ?? value
  }

  const clean = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replaceAll('"', "'")
    .replace(/\s+/g, " ")
    .trim()
  if (!clean) return "attachment"
  if (clean.length <= MAX_ATTACHMENT_NAME_LENGTH) return clean
  return `${clean.slice(0, MAX_ATTACHMENT_NAME_LENGTH - 3)}...`
}

export function toolAttachmentFilename(attachment: ToolAttachment) {
  if (!attachment.filename || /^data:/i.test(attachment.filename.trim())) return undefined
  const safe = boundedAttachmentName(attachment.filename)
    .replace(/[^a-z0-9 .()-]/gi, "-")
    .replace(/-+/g, "-")
    .replace(/^[ .-]+|[ .-]+$/g, "")
  return safe || undefined
}

export function toolAttachmentPlaceholder(attachment: ToolAttachment) {
  const name = attachment.filename ? `"${boundedAttachmentName(attachment.filename)}"` : "an unnamed attachment"
  const mime = attachment.mime.replace(/[^a-z0-9.+/-]/gi, "").slice(0, 80) || "unknown"
  return `[Tool attachment ${name} (${mime}) was retained but cannot be safely sent to this model/provider.]`
}
