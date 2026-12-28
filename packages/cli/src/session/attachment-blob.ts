import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Global } from "../global"

/**
 * Content-addressed store for inline media (`data:<mime>;base64,…` on user file
 * parts and tool-result attachments) and large completed tool text outputs
 * (`>= TOOL_OUTPUT_EXTERNALIZE_BYTES`). Stored entries carry the logical
 * reference `mimo-blob://<sha256>` instead, so reading history never parses
 * multi-MB payloads; they are read back only when a provider request or
 * portable export is built (`hydrate` / `hydrateAsync` / `hydrateFilesAsync` /
 * `hydratePart`).
 *
 * The reference names content, not a place: it resolves against the current
 * data root, so a moved or restored data directory keeps working, no host path
 * is persisted or published, and nothing can mistake engine storage for a
 * user's `file://`. Clients that need the bytes resolve the same way (the
 * root is `<data>/attachments`, see `blobPath`). The media type stays on the
 * part (`mime`), so one stored file serves every type it was written under.
 */
export const ROOT = path.join(Global.Path.data, "attachments")

export const SCHEME = "mimo-blob:"
export const TOOL_OUTPUT_EXTERNALIZE_BYTES = 32 * 1024
export const TOOL_OUTPUT_PREVIEW_CHARS = 4000
export const MISSING_TOOL_OUTPUT_TEXT = "[Tool output is no longer available]"
const REFERENCE = /^mimo-blob:\/\/([0-9a-f]{64})$/i
const DATA_URL = /^data:([^;,]+);base64,/i

/** `<root>/blobs/<sha[0:2]>/<sha[2:4]>/<sha256>` */
export function blobPath(sha256: string, root = ROOT) {
  const sha = sha256.toLowerCase()
  return path.join(root, "blobs", sha.slice(0, 2), sha.slice(2, 4), sha)
}

/** The sha256 a `mimo-blob://` reference names, or undefined for any other URL. */
export function referenceOf(url: string) {
  return REFERENCE.exec(url)?.[1]?.toLowerCase()
}

export function isBlobUrl(url: string) {
  return referenceOf(url) !== undefined
}

function prepareRoot(root: string) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  // Keep hashed media out of macOS Spotlight.
  const marker = path.join(root, ".metadata_never_index")
  if (!fs.existsSync(marker)) fs.writeFileSync(marker, "")
}

function sha256Of(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}

/** Files already hashed by this process, keyed by path → `${size}:${mtimeMs}`. */
const verified = new Map<string, string>()

function stamp(stat: fs.Stats) {
  return `${stat.size}:${stat.mtimeMs}`
}

function intact(sha: string, file: string, stat: fs.Stats) {
  if (verified.get(file) === stamp(stat)) return true
  try {
    return verifiedBytes(sha, fs.readFileSync(file), stat, file) !== undefined
  } catch {
    return false
  }
}

/** Bytes of a stored blob, or undefined when they no longer match its hash. */
function verifiedBytes(sha: string, bytes: Buffer, stat: fs.Stats, file: string) {
  if (verified.get(file) === stamp(stat)) return bytes
  if (sha256Of(bytes) !== sha) return
  verified.set(file, stamp(stat))
  return bytes
}

/** Best-effort: a read-only file must be made writable before Windows lets it be replaced or removed. */
function makeWritable(file: string) {
  try {
    fs.chmodSync(file, 0o644)
  } catch {
    // Already gone or not ours to change; the caller's next step reports what matters.
  }
}

/** Write `bytes` once under their sha256 and return the `mimo-blob://` reference. */
export function put(bytes: Uint8Array, root = ROOT) {
  const sha = sha256Of(bytes)
  const reference = `${SCHEME}//${sha}`
  const file = blobPath(sha, root)
  const existing = fs.statSync(file, { throwIfNoEntry: false })
  // Dedup hit only for an intact file: a same-size file is hashed once per process, so equal-length
  // corruption is replaced here rather than surviving until every read reports it missing.
  if (existing?.size === bytes.byteLength && intact(sha, file, existing)) return reference
  prepareRoot(root)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  // The temp file stays writable until it is in place, so a failed rename can always clean it up.
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  try {
    const fd = fs.openSync(temp, "w", 0o600)
    try {
      fs.writeFileSync(fd, bytes)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    // Replace a truncated or corrupt leftover in one rename; never delete the target first, so a
    // concurrent writer's good copy is never removed. POSIX renames over a read-only file; Windows
    // needs the target writable.
    if (existing) makeWritable(file)
    fs.renameSync(temp, file)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    // Blobs are immutable and content-addressed: another writer that got there
    // first (Windows reports EPERM/EEXIST while it holds the target) produced the
    // same bytes, so its file is ours too.
    if (fs.statSync(file, { throwIfNoEntry: false })?.size !== bytes.byteLength) throw error
    return reference
  }
  try {
    fs.chmodSync(file, 0o444)
  } catch {
    // Read-only is protection, not correctness: reads verify the hash either way.
  }
  return reference
}

/**
 * Move an inline base64 `url` into the store. Anything that is not a canonical
 * base64 data URL whose media type is exactly `mime` (paths, http, references,
 * mismatched or malformed payloads) is returned unchanged, so a payload the
 * request builders would reject is never laundered into a valid one, and every
 * reference hydrates back to the exact URL it replaced.
 */
export function externalize<T extends { mime: string; url: string }>(file: T, root = ROOT): T {
  const match = file.url.match(DATA_URL)
  if (!match) return file
  if (match[1] !== file.mime) return file
  const payload = file.url.slice(match[0].length)
  if (payload.length === 0 || payload.length % 4 !== 0) return file
  const bytes = Buffer.from(payload, "base64")
  if (bytes.toString("base64") !== payload) return file
  return { ...file, url: put(bytes, root) }
}

function inline<T extends { mime: string; url: string }>(
  file: T,
  bytes: Buffer | undefined,
  trustedUrls?: Set<string>,
): T {
  if (!bytes) return file
  const url = `data:${file.mime};base64,${bytes.toString("base64")}`
  if (bytes.length > 0) trustedUrls?.add(url)
  return { ...file, url }
}

/**
 * Inverse of `externalize`. A reference whose blob is missing or corrupt stays a
 * reference; callers check `isBlobUrl` on the result to tell it apart.
 */
export function hydrate<T extends { mime: string; url: string }>(
  file: T,
  root = ROOT,
  trustedUrls?: Set<string>,
): T {
  const sha = referenceOf(file.url)
  if (!sha) return file
  const target = blobPath(sha, root)
  try {
    const stat = fs.statSync(target)
    return inline(file, verifiedBytes(sha, fs.readFileSync(target), stat, target), trustedUrls)
  } catch {
    return file
  }
}

/** `hydrate` without blocking the event loop on the read. */
export async function hydrateAsync<T extends { mime: string; url: string }>(
  file: T,
  root = ROOT,
  trustedUrls?: Set<string>,
): Promise<T> {
  const sha = referenceOf(file.url)
  if (!sha) return file
  const target = blobPath(sha, root)
  try {
    const stat = await fs.promises.stat(target)
    return inline(file, verifiedBytes(sha, await fs.promises.readFile(target), stat, target), trustedUrls)
  } catch {
    return file
  }
}

/** Read verified UTF-8 text for a `mimo-blob://` reference, or undefined if missing/corrupt. */
export function readText(url: string, root = ROOT): string | undefined {
  const sha = referenceOf(url)
  if (!sha) return undefined
  const target = blobPath(sha, root)
  try {
    const stat = fs.statSync(target)
    return verifiedBytes(sha, fs.readFileSync(target), stat, target)?.toString("utf8")
  } catch {
    return undefined
  }
}

/** `readText` without blocking the event loop on the read. */
export async function readTextAsync(url: string, root = ROOT): Promise<string | undefined> {
  const sha = referenceOf(url)
  if (!sha) return undefined
  const target = blobPath(sha, root)
  try {
    const stat = await fs.promises.stat(target)
    return verifiedBytes(sha, await fs.promises.readFile(target), stat, target)?.toString("utf8")
  } catch {
    return undefined
  }
}

/** Byte size of a stored blob via stat without reading its payload, or undefined if absent. */
export function blobByteSize(url: string, root = ROOT): number | undefined {
  const sha = referenceOf(url)
  if (!sha) return undefined
  try {
    return fs.statSync(blobPath(sha, root)).size
  } catch {
    return undefined
  }
}

/**
 * Resolve a completed tool output string for display or text inspection.
 * When `output` is a `mimo-blob://` reference, reads the stored UTF-8 text and
 * falls back to `metadata.outputPreview` and then `MISSING_TOOL_OUTPUT_TEXT`
 * so raw blob URIs never leak to user-facing or text-matching consumers.
 */
export function resolveDisplayOutput(
  output: string | undefined,
  metadata?: Record<string, unknown>,
  root = ROOT,
): string {
  if (typeof output !== "string") return ""
  if (!isBlobUrl(output)) return output
  const text = readText(output, root)
  if (text !== undefined) return text
  if (typeof metadata?.outputPreview === "string") return metadata.outputPreview
  return MISSING_TOOL_OUTPUT_TEXT
}

type Media = { mime: string; url: string }
type MediaFn = <F extends Media>(file: F) => F
type PartShape = {
  type?: unknown
  mime?: unknown
  url?: unknown
  state?: {
    status?: unknown
    attachments?: unknown
    output?: unknown
    metadata?: unknown
    time?: { compacted?: unknown }
  }
}

function isMedia(value: unknown): value is Media {
  if (!value || typeof value !== "object") return false
  const item: { mime?: unknown; url?: unknown } = value
  return typeof item.mime === "string" && typeof item.url === "string"
}

function toolAttachments(part: object): unknown[] | undefined {
  const value: PartShape = part
  const state = value.state
  if (value.type !== "tool" || !state || (state.status !== "completed" && state.status !== "error")) return
  return Array.isArray(state.attachments) ? state.attachments : undefined
}

/** The media-bearing files of a part: a file part itself, or a finished tool result's attachments. */
function filesOf(part: object): Media[] {
  const value: PartShape = part
  if (value.type === "file") return isMedia(part) ? [part] : []
  return (toolAttachments(part) ?? []).filter(isMedia)
}

/**
 * Apply `fn` to every media-bearing file of a part. Structural so it serves both
 * live parts and raw `part.data` rows (the background migration) without
 * importing MessageV2; malformed entries in old rows are passed through untouched.
 */
export function mapFiles<P extends object>(part: P, fn: MediaFn): P {
  const value: PartShape = part
  if (value.type === "file") return isMedia(part) ? fn(part) : part
  const attachments = toolAttachments(part)
  if (!attachments?.length) return part
  return { ...part, state: { ...value.state, attachments: attachments.map((item) => (isMedia(item) ? fn(item) : item)) } }
}

/**
 * Move a part's inline media (user `file` parts and finished tool `attachments`)
 * and large completed tool `state.output` strings (`>= TOOL_OUTPUT_EXTERNALIZE_BYTES`)
 * into the content-addressed blob store.
 */
export function externalizePart<P extends object>(part: P, root = ROOT): P {
  let changed = false
  let next: P = mapFiles(part, (file) => {
    const moved = externalize(file, root)
    if (moved !== file) changed = true
    return moved
  })
  const nextValue: PartShape = next
  const state = nextValue.state
  if (
    nextValue.type === "tool" &&
    state?.status === "completed" &&
    typeof state.output === "string" &&
    !isBlobUrl(state.output) &&
    Buffer.byteLength(state.output, "utf8") >= TOOL_OUTPUT_EXTERNALIZE_BYTES
  ) {
    const originalOutput = state.output
    const blobUrl = put(Buffer.from(originalOutput, "utf8"), root)
    const rawMeta =
      state.metadata && typeof state.metadata === "object" && !Array.isArray(state.metadata)
        ? (state.metadata as Record<string, unknown>)
        : {}
    const nextMeta: Record<string, unknown> = {
      ...rawMeta,
      outputPreview:
        typeof rawMeta.outputPreview === "string"
          ? rawMeta.outputPreview
          : originalOutput.slice(0, TOOL_OUTPUT_PREVIEW_CHARS),
    }
    if (
      typeof nextMeta.output === "string" &&
      !isBlobUrl(nextMeta.output) &&
      nextMeta.output.length > TOOL_OUTPUT_PREVIEW_CHARS
    ) {
      nextMeta.output = put(Buffer.from(nextMeta.output, "utf8"), root)
    }
    next = {
      ...next,
      state: {
        ...state,
        output: blobUrl,
        metadata: nextMeta,
      },
    }
    changed = true
  }
  // Unchanged parts keep their identity, so callers can tell "nothing to move" cheaply.
  return changed ? next : part
}

/** Synchronously hydrate stored media files and externalized completed tool `state.output`. */
export function hydratePart<P extends object>(part: P, root = ROOT): P {
  let next = mapFiles(part, (file) => hydrate(file, root))
  const value: PartShape = next
  const state = value.state
  if (value.type === "tool" && state?.status === "completed") {
    let nextOutput = state.output
    let outputHydrated = false
    if (typeof state.output === "string" && isBlobUrl(state.output)) {
      const text = readText(state.output, root)
      if (text !== undefined) {
        nextOutput = text
        outputHydrated = true
      }
    }
    const rawMeta =
      state.metadata && typeof state.metadata === "object" && !Array.isArray(state.metadata)
        ? (state.metadata as Record<string, unknown>)
        : undefined
    let nextMeta = rawMeta
    if (rawMeta) {
      let metaChanged = false
      const copy = { ...rawMeta }
      if (typeof copy.output === "string" && isBlobUrl(copy.output)) {
        const metaText = readText(copy.output, root)
        if (metaText !== undefined) {
          copy.output = metaText
          metaChanged = true
        }
      }
      if (
        outputHydrated &&
        typeof nextOutput === "string" &&
        typeof copy.outputPreview === "string" &&
        copy.outputPreview === nextOutput.slice(0, TOOL_OUTPUT_PREVIEW_CHARS)
      ) {
        delete copy.outputPreview
        metaChanged = true
      }
      if (metaChanged) nextMeta = copy
    }
    if (outputHydrated || nextMeta !== rawMeta) {
      next = {
        ...next,
        state: {
          ...state,
          output: nextOutput,
          ...(nextMeta !== undefined ? { metadata: nextMeta } : {}),
        },
      }
    }
  }
  return next
}

/**
 * Concurrently hydrate a part's stored media files and non-compacted completed
 * tool `state.output` off the event loop. Missing/corrupt blobs stay as
 * `mimo-blob://` references so callers detect and fall back cleanly.
 */
export async function hydrateFilesAsync<P extends object>(
  part: P,
  root = ROOT,
  options?: { media?: boolean; toolOutput?: boolean; trustedUrls?: Set<string> },
): Promise<P> {
  const hydrateMediaFiles = options?.media ?? true
  const hydrateToolOutput = options?.toolOutput ?? true
  const files = hydrateMediaFiles ? filesOf(part).filter((file) => isBlobUrl(file.url)) : []
  const value: PartShape = part
  const state = value.state
  const outputRef =
    hydrateToolOutput &&
    value.type === "tool" &&
    state?.status === "completed" &&
    !state.time?.compacted &&
    typeof state.output === "string" &&
    isBlobUrl(state.output)
      ? state.output
      : undefined
  if (files.length === 0 && !outputRef) return part

  const [loadedEntries, hydratedOutput] = await Promise.all([
    Promise.all(files.map(async (file) => [file, await hydrateAsync(file, root, options?.trustedUrls)] as const)),
    outputRef ? readTextAsync(outputRef, root) : Promise.resolve(undefined),
  ])

  let next = part
  if (loadedEntries.length > 0) {
    const loaded = new Map<Media, Media>(loadedEntries)
    next = mapFiles(next, (file) => {
      const moved = loaded.get(file)
      return moved ? { ...file, url: moved.url } : file
    })
  }
  if (hydratedOutput !== undefined) {
    const nextValue: PartShape = next
    next = { ...next, state: { ...nextValue.state, output: hydratedOutput } }
  }
  return next
}

/**
 * Event payloads leaving this machine (sync export, workspace transfer) or compared against
 * incoming ones (restore) carry stored media and externalized tool output inline.
 */
export function portableEvent<D>(data: D): D {
  const value: { part?: unknown } | null = data && typeof data === "object" ? data : null
  if (!value?.part || typeof value.part !== "object") return data
  return { ...data, part: hydratePart(value.part) }
}

export * as AttachmentBlob from "./attachment-blob"
