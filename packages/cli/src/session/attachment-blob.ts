import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Global } from "../global"

/**
 * Content-addressed store for media bytes that used to sit inline in `part.data`
 * as `data:<mime>;base64,…`. A stored file part carries `file://<root>/<sha[0:2]>/<sha>.<ext>`
 * instead, so reading history never parses the bytes; they are read back and
 * base64-encoded only when a provider request is built (`hydrate`).
 *
 * The extension follows the mime so file viewers (and the desktop `mimofile://`
 * guard, which types files by extension) can open a blob directly.
 */
export const ROOT = path.join(Global.Path.data, "attachments")

const DATA_URL = /^data:([^;,]+);base64,/i

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "image/heic": "heic",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-msvideo": "avi",
  "video/x-ms-wmv": "wmv",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/ogg": "ogg",
  "audio/webm": "weba",
  "application/pdf": "pdf",
}

function extension(mime: string) {
  return EXTENSIONS[mime.toLowerCase()] ?? "bin"
}

export function blobPath(sha256: string, mime: string, root = ROOT) {
  return path.join(root, sha256.slice(0, 2), `${sha256}.${extension(mime)}`)
}

const BLOB_RELATIVE = /^[0-9a-f]{2}[\\/]([0-9a-f]{64})\.[a-z0-9]+$/

/**
 * True when `url` is a `file:` URL naming a blob of the store: exactly
 * `<root>/<sha[0:2]>/<sha256>.<ext>`, so store bookkeeping (markers, temp files)
 * and arbitrary paths under the root never count as stored media.
 */
export function isBlobUrl(url: string, root = ROOT) {
  if (!/^file:/i.test(url)) return false
  let file: string
  try {
    file = fileURLToPath(url)
  } catch {
    return false
  }
  const relative = path.relative(root, file)
  const match = BLOB_RELATIVE.exec(relative)
  return !!match && match[1]!.startsWith(relative.slice(0, 2))
}

/** Write `bytes` once under their sha256 and return the blob's `file:` URL. */
export function put(bytes: Uint8Array, mime: string, root = ROOT) {
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  const file = blobPath(sha256, mime, root)
  if (fs.existsSync(file)) return pathToFileURL(file).href
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  try {
    fs.writeFileSync(temp, bytes)
    fs.renameSync(temp, file)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    // Blobs are immutable and content-addressed: another writer that got there
    // first (Windows reports EPERM/EEXIST while it holds the target) produced the
    // same bytes, so its file is ours too.
    if (!fs.existsSync(file)) throw error
  }
  return pathToFileURL(file).href
}

const BASE64 = /^[a-z0-9+/]+={0,2}$/i

/**
 * Move an inline base64 `url` into the store. Anything that is not a canonical
 * base64 data URL whose media type is exactly `mime` (paths, http, stored blobs,
 * mismatched or malformed payloads) is returned unchanged, so a payload the
 * request builders would reject is never laundered into a valid one, and every
 * stored blob hydrates back to the exact URL it replaced.
 */
export function externalize<T extends { mime: string; url: string }>(file: T, root = ROOT): T {
  const match = file.url.match(DATA_URL)
  if (!match) return file
  if (match[1] !== file.mime) return file
  const payload = file.url.slice(match[0].length)
  if (payload.length % 4 !== 0 || !BASE64.test(payload)) return file
  const bytes = Buffer.from(payload, "base64")
  // Only canonical payloads move, so `hydrate` restores the exact URL and stored
  // rows compare equal to what was written (e.g. idempotent re-import).
  if (bytes.toString("base64") !== payload) return file
  return { ...file, url: put(bytes, file.mime, root) }
}

/**
 * Inverse of `externalize` at request time. A blob whose file is gone keeps its
 * `file:` URL; callers check `isBlobUrl` on the result to tell it apart.
 */
export function hydrate<T extends { mime: string; url: string }>(file: T, root = ROOT): T {
  if (!isBlobUrl(file.url, root)) return file
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(fileURLToPath(file.url))
  } catch {
    return file
  }
  return { ...file, url: `data:${file.mime};base64,${bytes.toString("base64")}` }
}

type Media = { mime: string; url: string }
type MediaFn = <F extends Media>(file: F) => F
type PartShape = { type?: unknown; mime?: unknown; url?: unknown; state?: { status?: unknown; attachments?: unknown } }

function isMedia(value: unknown): value is Media {
  if (!value || typeof value !== "object") return false
  const item: { mime?: unknown; url?: unknown } = value
  return typeof item.mime === "string" && typeof item.url === "string"
}

/**
 * Apply `fn` to every media-bearing file of a part — a file part itself, or a
 * finished tool result's attachments. Structural so it serves both live parts
 * and raw `part.data` rows (the background migration) without importing
 * MessageV2; malformed entries in old rows are passed through untouched.
 */
export function mapFiles<P extends object>(part: P, fn: MediaFn): P {
  const value: PartShape = part
  if (value.type === "file") {
    if (typeof value.mime !== "string" || typeof value.url !== "string") return part
    return fn({ ...part, mime: value.mime, url: value.url })
  }
  const state = value.state
  if (value.type !== "tool" || !state || (state.status !== "completed" && state.status !== "error")) return part
  if (!Array.isArray(state.attachments) || state.attachments.length === 0) return part
  const attachments: unknown[] = state.attachments
  return { ...part, state: { ...state, attachments: attachments.map((item) => (isMedia(item) ? fn(item) : item)) } }
}

export * as AttachmentBlob from "./attachment-blob"
