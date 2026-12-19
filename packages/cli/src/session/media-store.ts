import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Global } from "@/global"
import { Flag } from "@/flag/flag"
import { Database, and, eq, sql } from "@/storage"
import { PartTable } from "./session.sql"
import type { MessageV2 } from "./message-v2"
import { PartID, type SessionID } from "./schema"
import {
  base64Length,
  classifyAttachment,
  isAudioAttachment,
  isVideoAttachment,
  MAX_MEDIA_BASE64_BYTES,
  oversizedAttachmentNotice,
  oversizedMediaNotice,
} from "@/util/media"
import { shrinkAttachment } from "@/provider/image"

export const MEDIA_URL_PREFIX = "media://"
export const PART_MEDIA_URL_PREFIX = "part-media://"
export const DEFAULT_MAX_MODEL_MEDIA_BYTES = 40 * 1024 * 1024
export const MEDIA_BUDGET_OMITTED_NOTICE =
  "[Media omitted from provider request to keep the request body under the configured media budget.]"

const MEDIA_REF_RE = /^media:\/\/([a-f0-9]{64})\.([a-z0-9]{1,10})$/
const PART_MEDIA_REF_RE = /^part-media:\/\/([A-Za-z0-9_-]+)(?:\/(\d+))?$/

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/x-msvideo": "avi",
  "video/x-ms-wmv": "wmv",
  "video/webm": "webm",
  "text/plain": "txt",
  "text/csv": "csv",
  "text/html": "html",
  "text/markdown": "md",
}

const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  mov: "video/quicktime",
  avi: "video/x-msvideo",
  wmv: "video/x-ms-wmv",
  webm: "video/webm",
  txt: "text/plain",
  csv: "text/csv",
  html: "text/html",
  md: "text/markdown",
}

export function mediaRoot(): string {
  const override = process.env["MIMOCODE_MEDIA_DIR"]
  if (override && path.isAbsolute(override)) return override
  return path.join(Global.Path.data, "media")
}

export function mimeToExtension(mime: string): string {
  const normalized = mime.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  return MIME_TO_EXT[normalized] ?? "bin"
}

export function extensionToMime(ext: string): string {
  return EXT_TO_MIME[ext.toLowerCase()] ?? "application/octet-stream"
}

export function parseMediaRef(url: string): { hash: string; ext: string } | undefined {
  const match = MEDIA_REF_RE.exec(url)
  if (!match) return undefined
  return { hash: match[1], ext: match[2] }
}

export function parsePartMediaRef(url: string): { partID: string; attachmentIndex?: number } | undefined {
  const match = PART_MEDIA_REF_RE.exec(url)
  if (!match) return undefined
  const idx = match[2] !== undefined ? Number(match[2]) : undefined
  if (idx !== undefined && (!Number.isSafeInteger(idx) || idx < 0)) return undefined
  return { partID: match[1], attachmentIndex: idx }
}

export function isMediaRef(url: string): boolean {
  return parseMediaRef(url) !== undefined || parsePartMediaRef(url) !== undefined
}

export function resolveMediaFilePath(url: string): string | undefined {
  const parsed = parseMediaRef(url)
  if (!parsed) return undefined
  return path.join(mediaRoot(), parsed.hash.slice(0, 2), `${parsed.hash}.${parsed.ext}`)
}

export interface ParsedInlineDataUrl {
  mime: string
  base64Start: number
  base64Length: number
  decodedBytes: number
}

/**
 * O(1) header parse and size calculation for `data:<mime>[;...];base64,<payload>`.
 * Avoids regex backtracking and multi-MB substring copies.
 */
export function parseInlineDataUrl(url: string): ParsedInlineDataUrl | undefined {
  if (url.length < 13) return undefined
  if (!url.startsWith("data:") && !url.startsWith("DATA:")) {
    if (url.slice(0, 5).toLowerCase() !== "data:") return undefined
  }
  const comma = url.indexOf(",")
  if (comma < 12) return undefined
  const header = url.slice(5, comma)
  const fields = header.split(";")
  if (fields.length < 2) return undefined
  if (fields.at(-1)?.toLowerCase() !== "base64") return undefined
  const mime = fields[0]?.trim().toLowerCase()
  if (!mime || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(mime)) return undefined
  const base64Start = comma + 1
  const b64Len = url.length - base64Start
  if (b64Len <= 0) return undefined
  const padding = url.endsWith("==") ? 2 : url.endsWith("=") ? 1 : 0
  const decodedBytes = Math.max(0, Math.floor((b64Len * 3) / 4) - padding)
  return { mime, base64Start, base64Length: b64Len, decodedBytes }
}

/**
 * Atomically persist raw bytes under `<mediaRoot>/<sha256[0..1]>/<sha256>.<ext>`.
 * Content-addressed: identical bytes deduplicate without redundant disk writes.
 */
export function storeMediaBytes(mime: string, bytes: Uint8Array | Buffer): { url: string; size: number; path: string } {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const hash = createHash("sha256").update(buf).digest("hex")
  const ext = mimeToExtension(mime)
  const url = `${MEDIA_URL_PREFIX}${hash}.${ext}`
  const target = path.join(mediaRoot(), hash.slice(0, 2), `${hash}.${ext}`)

  try {
    const existing = fs.statSync(target)
    if (existing.isFile() && existing.size === buf.byteLength) {
      return { url, size: buf.byteLength, path: target }
    }
  } catch {
    // Not present yet; proceed to atomic write.
  }

  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${hash}.${ext}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`)
  let fd: number | undefined
  try {
    fd = fs.openSync(tmp, "wx", 0o600)
    let written = 0
    while (written < buf.byteLength) {
      written += fs.writeSync(fd, buf, written, buf.byteLength - written)
    }
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    try {
      fs.renameSync(tmp, target)
    } catch (renameErr) {
      // On concurrent write (especially Windows), reuse existing identical target.
      try {
        const existing = fs.statSync(target)
        if (existing.isFile() && existing.size === buf.byteLength) {
          fs.rmSync(tmp, { force: true })
          return { url, size: buf.byteLength, path: target }
        }
      } catch {
        // Fall through to rethrow original error.
      }
      throw renameErr
    }
    return { url, size: buf.byteLength, path: target }
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
    try {
      fs.rmSync(tmp, { force: true })
    } catch {}
    throw err
  }
}

function externalizeFileAttachment(
  attachment: MessageV2.FilePart,
  label: string,
): { kept: MessageV2.FilePart } | { droppedNotice: string } {
  if (parseMediaRef(attachment.url)) {
    if (attachment.size !== undefined) return { kept: attachment }
    const filePath = resolveMediaFilePath(attachment.url)
    if (filePath) {
      try {
        const st = fs.statSync(filePath)
        if (st.isFile()) return { kept: { ...attachment, size: st.size } }
      } catch {}
    }
    return { kept: attachment }
  }

  const parsed = parseInlineDataUrl(attachment.url)
  if (!parsed) return { kept: attachment }

  const mime = attachment.mime || parsed.mime
  if (isAudioAttachment(mime) || isVideoAttachment(mime)) {
    if (parsed.base64Length > MAX_MEDIA_BASE64_BYTES) {
      return {
        droppedNotice: oversizedMediaNotice({
          label,
          size: parsed.decodedBytes,
          hint: "It was dropped.",
        }),
      }
    }
    const bytes = Buffer.from(attachment.url.slice(parsed.base64Start), "base64")
    const stored = storeMediaBytes(mime, bytes)
    return { kept: { ...attachment, mime, url: stored.url, size: stored.size } }
  }

  const verdict = classifyAttachment(mime, parsed.decodedBytes)
  if (verdict === "reject") {
    return {
      droppedNotice: oversizedAttachmentNotice({
        label,
        size: parsed.decodedBytes,
        hint: "It was dropped.",
      }),
    }
  }

  const rawBytes = Buffer.from(attachment.url.slice(parsed.base64Start), "base64")
  if (verdict === "shrink") {
    const fitted = shrinkAttachment(mime, rawBytes)
    if (!fitted) {
      return {
        droppedNotice: oversizedAttachmentNotice({
          label,
          size: rawBytes.byteLength,
          compressed: true,
          hint: "It was dropped.",
        }),
      }
    }
    const stored = storeMediaBytes(fitted.mime, Buffer.from(fitted.base64, "base64"))
    return { kept: { ...attachment, mime: fitted.mime, url: stored.url, size: stored.size } }
  }

  const stored = storeMediaBytes(mime, rawBytes)
  return { kept: { ...attachment, mime, url: stored.url, size: stored.size } }
}

export function externalizeToolAttachments(attachments: readonly MessageV2.FilePart[] | undefined): {
  attachments: MessageV2.FilePart[] | undefined
  notices: string[]
  changed: boolean
} {
  if (!attachments || attachments.length === 0) {
    return { attachments: attachments ? [] : undefined, notices: [], changed: false }
  }
  let changed = false
  const nextAttachments: MessageV2.FilePart[] = []
  const notices: string[] = []
  for (const attachment of attachments) {
    const label = attachment.filename ? `"${attachment.filename}" (${attachment.mime})` : attachment.mime
    const result = externalizeFileAttachment(attachment, label)
    if ("droppedNotice" in result) {
      changed = true
      notices.push(result.droppedNotice)
      continue
    }
    if (result.kept !== attachment) changed = true
    nextAttachments.push(result.kept)
  }
  return {
    attachments: nextAttachments.length > 0 ? nextAttachments : undefined,
    notices,
    changed,
  }
}

/**
 * Unified persistence boundary normalizer: moves inline `data:` base64 payloads
 * out of `PartTable.data` into content-addressed files under `mediaRoot()` and
 * enforces attachment size caps across all write paths (built-in tools, MCP,
 * actor, cancel settlement, user uploads).
 *
 * Returns a new shallow-copied part when modified, or the original part when
 * nothing needed externalizing. Does not mutate the caller's object.
 */
export function externalizePartMedia<T extends MessageV2.Part>(part: T): T {
  if (part.type === "file") {
    const label = part.filename ? `"${part.filename}" (${part.mime})` : part.mime
    const result = externalizeFileAttachment(part, label)
    if ("droppedNotice" in result) {
      // Top-level FilePart size rejection is handled at prompt/inbox ingress where
      // it can be converted to a synthetic text notice; if a direct caller bypasses
      // ingress with an oversized FilePart, fail closed rather than writing huge
      // bytes into SQLite.
      throw new Error(result.droppedNotice)
    }
    return { ...part, ...result.kept }
  }

  if (part.type === "tool" && (part.state.status === "completed" || part.state.status === "error")) {
    const { attachments: nextAttachments, notices, changed } = externalizeToolAttachments(part.state.attachments)
    if (!changed) return part

    const suffix = notices.length > 0 ? notices.join("\n") : ""
    if (part.state.status === "completed") {
      const nextOutput = suffix
        ? part.state.output
          ? `${part.state.output}\n${suffix}`
          : suffix
        : part.state.output
      return {
        ...part,
        state: {
          ...part.state,
          output: nextOutput,
          attachments: nextAttachments,
        },
      }
    }

    const nextError = suffix
      ? part.state.error
        ? `${part.state.error}\n${suffix}`
        : suffix
      : part.state.error
    return {
      ...part,
      state: {
        ...part.state,
        error: nextError,
        attachments: nextAttachments,
      },
    }
  }

  return part
}

export interface LoadedMedia {
  mime: string
  bytes: Buffer
  size: number
  filename?: string
  filePath?: string
}

/**
 * Verify whether a `media://<hash>.<ext>` ref is referenced by at least one part
 * in `sessionID`, preventing cross-session reads on the HTTP media endpoint.
 */
export function findSessionMediaRefMetadata(
  sessionID: SessionID,
  ref: string,
): { owned: boolean; mime?: string; filename?: string } {
  const row = Database.use((db) =>
    db
      .select({
        mime: sql<string | null>`
          CASE
            WHEN json_extract(${PartTable.data}, '$.type') = 'file'
                 AND json_extract(${PartTable.data}, '$.url') = ${ref}
              THEN json_extract(${PartTable.data}, '$.mime')
            WHEN json_extract(${PartTable.data}, '$.type') = 'tool'
                 AND json_type(${PartTable.data}, '$.state.attachments') = 'array'
              THEN (
                SELECT json_extract(att.value, '$.mime')
                FROM json_each(${PartTable.data}, '$.state.attachments') AS att
                WHERE json_extract(att.value, '$.url') = ${ref}
                LIMIT 1
              )
            ELSE NULL
          END
        `,
        filename: sql<string | null>`
          CASE
            WHEN json_extract(${PartTable.data}, '$.type') = 'file'
                 AND json_extract(${PartTable.data}, '$.url') = ${ref}
              THEN json_extract(${PartTable.data}, '$.filename')
            WHEN json_extract(${PartTable.data}, '$.type') = 'tool'
                 AND json_type(${PartTable.data}, '$.state.attachments') = 'array'
              THEN (
                SELECT json_extract(att.value, '$.filename')
                FROM json_each(${PartTable.data}, '$.state.attachments') AS att
                WHERE json_extract(att.value, '$.url') = ${ref}
                LIMIT 1
              )
            ELSE NULL
          END
        `,
      })
      .from(PartTable)
      .where(
        and(
          eq(PartTable.session_id, sessionID),
          sql`instr(${PartTable.data}, ${ref}) > 0`,
          sql`(
            (json_extract(${PartTable.data}, '$.type') = 'file' AND json_extract(${PartTable.data}, '$.url') = ${ref})
            OR (
              json_extract(${PartTable.data}, '$.type') = 'tool'
              AND json_type(${PartTable.data}, '$.state.attachments') = 'array'
              AND EXISTS (
                SELECT 1
                FROM json_each(${PartTable.data}, '$.state.attachments') AS att
                WHERE json_extract(att.value, '$.url') = ${ref}
              )
            )
          )`,
        ),
      )
      .limit(1)
      .get(),
  )
  if (!row) return { owned: false }
  return {
    owned: true,
    mime: row.mime ?? undefined,
    filename: row.filename ?? undefined,
  }
}

function readLegacyPartMediaFromDb(
  partID: string,
  attachmentIndex: number | undefined,
  sessionID?: SessionID,
): LoadedMedia | undefined {
  const pid = PartID.make(partID)
  const where = sessionID ? and(eq(PartTable.id, pid), eq(PartTable.session_id, sessionID)) : eq(PartTable.id, pid)

  const row = Database.use((db) => {
    if (attachmentIndex === undefined) {
      return db
        .select({
          url: sql<string | null>`json_extract(${PartTable.data}, '$.url')`,
          mime: sql<string | null>`json_extract(${PartTable.data}, '$.mime')`,
          filename: sql<string | null>`json_extract(${PartTable.data}, '$.filename')`,
        })
        .from(PartTable)
        .where(and(where, sql`json_extract(${PartTable.data}, '$.type') = 'file'`))
        .get()
    }
    const pathPrefix = `$.state.attachments[${attachmentIndex}]`
    return db
      .select({
        url: sql<string | null>`json_extract(${PartTable.data}, ${`${pathPrefix}.url`})`,
        mime: sql<string | null>`json_extract(${PartTable.data}, ${`${pathPrefix}.mime`})`,
        filename: sql<string | null>`json_extract(${PartTable.data}, ${`${pathPrefix}.filename`})`,
      })
      .from(PartTable)
      .where(and(where, sql`json_extract(${PartTable.data}, '$.type') = 'tool'`))
      .get()
  })

  const url = row?.url ?? undefined
  if (!url) return undefined

  if (parseMediaRef(url)) {
    return readMediaRef(url, {
      mimeHint: row?.mime ?? undefined,
      filenameHint: row?.filename ?? undefined,
    })
  }

  const parsed = parseInlineDataUrl(url)
  if (!parsed) return undefined
  const bytes = Buffer.from(url.slice(parsed.base64Start), "base64")
  return {
    mime: row?.mime ?? parsed.mime,
    bytes,
    size: bytes.byteLength,
    filename: row?.filename ?? undefined,
  }
}

/**
 * Load raw bytes for either an external `media://<sha256>.<ext>` file or a legacy
 * inline `part-media://<partID>[/<index>]` SQLite attachment on demand.
 */
export function readMediaRef(
  ref: string,
  options?: { sessionID?: SessionID; requireSessionOwnership?: boolean; mimeHint?: string; filenameHint?: string },
): LoadedMedia | undefined {
  const external = parseMediaRef(ref)
  if (external) {
    let mime = options?.mimeHint
    let filename = options?.filenameHint
    if (options?.requireSessionOwnership) {
      if (!options.sessionID) return undefined
      const meta = findSessionMediaRefMetadata(options.sessionID, ref)
      if (!meta.owned) return undefined
      mime ??= meta.mime
      filename ??= meta.filename
    }
    const filePath = resolveMediaFilePath(ref)
    if (!filePath) return undefined
    try {
      const bytes = fs.readFileSync(filePath)
      return {
        mime: mime ?? extensionToMime(external.ext),
        bytes,
        size: bytes.byteLength,
        filename,
        filePath,
      }
    } catch {
      return undefined
    }
  }

  const legacy = parsePartMediaRef(ref)
  if (legacy) {
    return readLegacyPartMediaFromDb(legacy.partID, legacy.attachmentIndex, options?.sessionID)
  }

  return undefined
}

/**
 * O(1) size probe without loading binary bytes into the JS heap.
 */
export function statMediaRefBytes(ref: string, sizeHint?: number, sessionID?: SessionID): number | undefined {
  if (typeof sizeHint === "number" && Number.isFinite(sizeHint) && sizeHint >= 0) return sizeHint

  const external = parseMediaRef(ref)
  if (external) {
    const filePath = resolveMediaFilePath(ref)
    if (!filePath) return undefined
    try {
      const st = fs.statSync(filePath)
      return st.isFile() ? st.size : undefined
    } catch {
      return undefined
    }
  }

  const legacy = parsePartMediaRef(ref)
  if (legacy) {
    const pid = PartID.make(legacy.partID)
    const where = sessionID ? and(eq(PartTable.id, pid), eq(PartTable.session_id, sessionID)) : eq(PartTable.id, pid)
    const urlPath =
      legacy.attachmentIndex === undefined ? "$.url" : `$.state.attachments[${legacy.attachmentIndex}].url`
    const row = Database.use((db) =>
      db
        .select({
          bytes: sql<number | null>`
            CASE
              WHEN json_extract(${PartTable.data}, ${urlPath}) LIKE 'data:%;base64,%' THEN
                MAX(
                  0,
                  (length(json_extract(${PartTable.data}, ${urlPath})) - instr(json_extract(${PartTable.data}, ${urlPath}), ',')) * 3 / 4
                  - CASE
                      WHEN substr(json_extract(${PartTable.data}, ${urlPath}), -2) = '==' THEN 2
                      WHEN substr(json_extract(${PartTable.data}, ${urlPath}), -1) = '=' THEN 1
                      ELSE 0
                    END
                )
              ELSE NULL
            END
          `,
        })
        .from(PartTable)
        .where(where)
        .get(),
    )
    return row?.bytes ?? undefined
  }

  return undefined
}

function isSyntheticOnlyUser(msg: MessageV2.WithParts): boolean {
  if (msg.info.role !== "user") return false
  if (msg.parts.length === 0) return true
  return msg.parts.every((part) => part.type === "text" && part.synthetic === true)
}

function findLatestRealUserIndex(messages: readonly MessageV2.WithParts[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.info.role === "user" && !isSyntheticOnlyUser(msg)) return i
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].info.role === "user") return i
  }
  return -1
}

type RefSite =
  | {
      kind: "file"
      messageIndex: number
      partIndex: number
      part: MessageV2.FilePart
    }
  | {
      kind: "tool-attachment"
      messageIndex: number
      partIndex: number
      attachmentIndex: number
      part: MessageV2.FilePart
    }

type ResolvedRef =
  | { kind: "data-url"; url: string; mime: string }
  | { kind: "omitted"; notice: string }

function unavailableMediaNotice(part: MessageV2.FilePart): string {
  const label = part.filename ? `"${part.filename}" (${part.mime})` : part.mime
  return `[Media unavailable: ${label} could not be loaded from local media store.]`
}

/**
 * Resolve any remaining `media://` or `part-media://` references in `messages`
 * into `data:<mime>;base64,...` strings within a strict byte budget before
 * sending to the model provider.
 *
 * Priority mirrors desktop's R8 policy:
 *   1. Latest real user message media first (protected).
 *   2. Remaining historical media newest-to-oldest while within `maxTotalBytes`.
 *   3. Historical media beyond budget are never read from disk or SQLite — they
 *      become text omission notices on shallow-copied messages.
 */
export function materializeMessagesMediaForModel(
  messages: MessageV2.WithParts[],
  options?: { maxTotalBytes?: number },
): MessageV2.WithParts[] {
  const sites: RefSite[] = []
  let existingDataBytes = 0

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const msg = messages[messageIndex]
    for (let partIndex = 0; partIndex < msg.parts.length; partIndex++) {
      const part = msg.parts[partIndex]
      if (part.type === "file") {
        if (isMediaRef(part.url)) {
          sites.push({ kind: "file", messageIndex, partIndex, part })
        } else if (part.url.startsWith("data:")) {
          existingDataBytes += Buffer.byteLength(part.url, "utf8")
        }
        continue
      }
      if (part.type === "tool") {
        if (part.state.status === "completed" && part.state.time.compacted) continue
        if (part.state.status !== "completed" && part.state.status !== "error") continue
        const attachments = part.state.attachments
        if (!attachments?.length) continue
        for (let attachmentIndex = 0; attachmentIndex < attachments.length; attachmentIndex++) {
          const att = attachments[attachmentIndex]
          if (isMediaRef(att.url)) {
            sites.push({ kind: "tool-attachment", messageIndex, partIndex, attachmentIndex, part: att })
          } else if (att.url.startsWith("data:")) {
            existingDataBytes += Buffer.byteLength(att.url, "utf8")
          }
        }
      }
    }
  }

  if (sites.length === 0) return messages

  const maxTotalBytes = options?.maxTotalBytes ?? Flag.MIMOCODE_MAX_MODEL_MEDIA_BYTES
  const latestUserIdx = findLatestRealUserIndex(messages)
  const resolved = new Map<RefSite, ResolvedRef>()
  let usedBytes = existingDataBytes

  const loadSite = (site: RefSite, enforceBudget: boolean): void => {
    const part = site.part
    const rawSize = statMediaRefBytes(part.url, part.size, part.sessionID)
    const estimatedEncoded =
      rawSize !== undefined ? base64Length(rawSize) + `data:${part.mime};base64,`.length : undefined

    if (enforceBudget && estimatedEncoded !== undefined && usedBytes + estimatedEncoded > maxTotalBytes) {
      resolved.set(site, { kind: "omitted", notice: MEDIA_BUDGET_OMITTED_NOTICE })
      return
    }

    const loaded = readMediaRef(part.url, {
      sessionID: part.sessionID,
      mimeHint: part.mime,
      filenameHint: part.filename,
    })
    if (!loaded) {
      resolved.set(site, { kind: "omitted", notice: unavailableMediaNotice(part) })
      return
    }

    const dataUrl = `data:${loaded.mime};base64,${loaded.bytes.toString("base64")}`
    const actualEncoded = Buffer.byteLength(dataUrl, "utf8")
    if (enforceBudget && usedBytes + actualEncoded > maxTotalBytes) {
      resolved.set(site, { kind: "omitted", notice: MEDIA_BUDGET_OMITTED_NOTICE })
      return
    }

    usedBytes += actualEncoded
    resolved.set(site, { kind: "data-url", url: dataUrl, mime: loaded.mime })
  }

  // 1. Latest real user message first (always attempt load regardless of budget).
  for (const site of sites) {
    if (site.messageIndex === latestUserIdx) {
      loadSite(site, false)
    }
  }

  // 2. Remaining historical media newest-to-oldest within remaining budget.
  for (let i = sites.length - 1; i >= 0; i--) {
    const site = sites[i]
    if (site.messageIndex === latestUserIdx) continue
    loadSite(site, true)
  }

  // Build shallow-copied messages with resolved media/omissions.
  const siteByMsg = new Map<number, RefSite[]>()
  for (const site of sites) {
    const list = siteByMsg.get(site.messageIndex)
    if (list) list.push(site)
    else siteByMsg.set(site.messageIndex, [site])
  }

  return messages.map((msg, messageIndex) => {
    const msgSites = siteByMsg.get(messageIndex)
    if (!msgSites) return msg

    const fileByPart = new Map<number, ResolvedRef>()
    const toolByPart = new Map<number, Map<number, ResolvedRef>>()
    for (const site of msgSites) {
      const outcome = resolved.get(site)
      if (!outcome) continue
      if (site.kind === "file") {
        fileByPart.set(site.partIndex, outcome)
      } else {
        let map = toolByPart.get(site.partIndex)
        if (!map) {
          map = new Map()
          toolByPart.set(site.partIndex, map)
        }
        map.set(site.attachmentIndex, outcome)
      }
    }

    const nextParts: MessageV2.Part[] = msg.parts.map((part, partIndex) => {
      if (part.type === "file") {
        const outcome = fileByPart.get(partIndex)
        if (!outcome) return part
        if (outcome.kind === "data-url") {
          return { ...part, mime: outcome.mime, url: outcome.url }
        }
        return {
          id: part.id,
          sessionID: part.sessionID,
          messageID: part.messageID,
          type: "text" as const,
          synthetic: true,
          text: outcome.notice,
        }
      }

      if (part.type === "tool" && (part.state.status === "completed" || part.state.status === "error")) {
        const attMap = toolByPart.get(partIndex)
        if (!attMap || !part.state.attachments?.length) return part
        const nextAttachments: MessageV2.FilePart[] = []
        const notices: string[] = []
        for (let idx = 0; idx < part.state.attachments.length; idx++) {
          const att = part.state.attachments[idx]
          const outcome = attMap.get(idx)
          if (!outcome) {
            nextAttachments.push(att)
            continue
          }
          if (outcome.kind === "data-url") {
            nextAttachments.push({ ...att, mime: outcome.mime, url: outcome.url })
          } else {
            notices.push(outcome.notice)
          }
        }
        const suffix = notices.join("\n")
        if (part.state.status === "completed") {
          return {
            ...part,
            state: {
              ...part.state,
              output: suffix ? (part.state.output ? `${part.state.output}\n${suffix}` : suffix) : part.state.output,
              attachments: nextAttachments.length > 0 ? nextAttachments : undefined,
            },
          }
        }
        return {
          ...part,
          state: {
            ...part.state,
            error: suffix ? (part.state.error ? `${part.state.error}\n${suffix}` : suffix) : part.state.error,
            attachments: nextAttachments.length > 0 ? nextAttachments : undefined,
          },
        }
      }

      return part
    })

    return { info: msg.info, parts: nextParts }
  })
}

export interface StreamableMedia {
  mime: string
  size: number
  filename?: string
  filePath?: string
  bytes?: Buffer
}

/**
 * Resolve a `media://` or `part-media://` reference for HTTP streaming:
 * for external `media://` files, returns `{ filePath, size, mime }` without
 * reading the entire file into V8 heap; for legacy `part-media://` rows,
 * decodes that single attachment from SQLite.
 */
export function resolveMediaForStream(
  ref: string,
  options: { sessionID: SessionID; requireSessionOwnership?: boolean },
): StreamableMedia | undefined {
  const external = parseMediaRef(ref)
  if (external) {
    let mime: string | undefined
    let filename: string | undefined
    if (options.requireSessionOwnership) {
      const meta = findSessionMediaRefMetadata(options.sessionID, ref)
      if (!meta.owned) return undefined
      mime = meta.mime
      filename = meta.filename
    }
    const filePath = resolveMediaFilePath(ref)
    if (!filePath) return undefined
    try {
      const st = fs.statSync(filePath)
      if (!st.isFile()) return undefined
      return {
        mime: mime ?? extensionToMime(external.ext),
        size: st.size,
        filename,
        filePath,
      }
    } catch {
      return undefined
    }
  }

  const loaded = readMediaRef(ref, { sessionID: options.sessionID })
  if (!loaded) return undefined
  return {
    mime: loaded.mime,
    size: loaded.size,
    filename: loaded.filename,
    bytes: loaded.bytes,
  }
}

export const SessionMedia = {
  MEDIA_URL_PREFIX,
  PART_MEDIA_URL_PREFIX,
  DEFAULT_MAX_MODEL_MEDIA_BYTES,
  MEDIA_BUDGET_OMITTED_NOTICE,
  mediaRoot,
  mimeToExtension,
  extensionToMime,
  parseMediaRef,
  parsePartMediaRef,
  isMediaRef,
  resolveMediaFilePath,
  parseInlineDataUrl,
  storeMediaBytes,
  externalizePartMedia,
  externalizeToolAttachments,
  findSessionMediaRefMetadata,
  readMediaRef,
  resolveMediaForStream,
  statMediaRefBytes,
  materializeMessagesMediaForModel,
}
