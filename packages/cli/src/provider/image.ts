import { crc32, inflateSync } from "node:zlib"
import { PNG } from "pngjs"
import jpeg from "jpeg-js"
import z from "zod"
import { NamedError } from "@mimo-ai/shared/util/error"
import { sniffAttachmentMime } from "@/util/media"
import { Flag } from "@/flag/flag"
import type * as Provider from "./provider"
import { modelDeclaration } from "./capability-registry"

// Provider hard limit is 5 MiB (Bedrock/Anthropic reject a single image whose
// decoded base64 exceeds 5242880 bytes with a non-retryable 400). We compress
// below a slightly smaller ceiling so re-encode jitter can't push us back over.
export const DEFAULT_MAX_IMAGE_BYTES = 4_500_000
export const DEFAULT_MAX_IMAGE_DIMENSION = 2_000
export const MAX_DECODE_IMAGE_PIXELS = 64_000_000
export const MAX_JPEG_DECODE_MEMORY_MB = 512

export const ImageInputError = NamedError.create(
  "ImageInputError",
  z.object({
    reason: z.enum(["empty", "corrupt", "unsupported"]),
    mime: z.string().optional(),
    message: z.string(),
  }),
)

const EMPTY_IMAGE_MESSAGE = "ERROR: Image file is empty or corrupted. Please provide a valid image."
const CORRUPT_IMAGE_MESSAGE = "ERROR: Image file is corrupt or unreadable and was not sent to the model."

function unsupportedImageMessage(mime: string) {
  return `ERROR: Image type ${mime} is not supported by this model and could not be converted. The file was not sent.`
}

type Pixels = { data: Uint8Array | Buffer; width: number; height: number }
export type ImageDimensions = { width: number; height: number }

const jpegFrameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

function pngDimensions(bytes: Buffer): ImageDimensions | undefined {
  if (bytes.length < 24) return undefined
  if (!bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return undefined
  if (bytes.readUInt32BE(8) !== 13) return undefined
  if (bytes.toString("ascii", 12, 16) !== "IHDR") return undefined
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  if (!width || !height) return undefined
  return { width, height }
}

// Bound both the IDAT scratch buffer and the decompressed scanlines. Large
// and interlaced images still get the chunk and CRC checks below.
const MAX_PNG_CHECK_BYTES = 16 * 1024 * 1024

function validPngRows(data: Buffer, stride: number, expected: number) {
  // A crop can write short rows with a valid CRC. Each row must have the
  // advertised number of bytes, preceded by one of the five PNG filters.
  let rows: Buffer
  try {
    rows = inflateSync(data, { maxOutputLength: expected })
  } catch {
    return false
  }
  if (rows.length !== expected) return false
  for (let i = 0; i < expected; i += stride) {
    if (rows[i] > 4) return false
  }
  return true
}

// Check a newly read PNG once, before saving it to conversation history.
export function hasCompletePng(bytes: Buffer): boolean {
  const dims = pngDimensions(bytes)
  if (!dims) return false
  const channels = [1, 0, 3, 1, 2, 0, 4][bytes[25]]
  if (!channels || !bytes[24]) return false
  const stride = 1 + Math.ceil((dims.width * channels * bytes[24]) / 8)
  const expected = dims.height * stride
  const check = bytes[28] === 0 && bytes.length <= MAX_PNG_CHECK_BYTES && expected <= MAX_PNG_CHECK_BYTES
  const data = check ? Buffer.allocUnsafe(bytes.length) : undefined
  let length = 0
  let offset = 8
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset)
    const end = offset + 8 + size
    if (end + 4 > bytes.length) return false
    const type = bytes.toString("latin1", offset + 4, offset + 8)
    if (crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false
    if (type === "IDAT") {
      if (data) bytes.copy(data, length, offset + 8, end)
      length += size
    }
    if (type === "IEND") {
      if (size !== 0 || length === 0) return false
      return !data || validPngRows(data.subarray(0, length), stride, expected)
    }
    offset = end + 4
  }
  return false
}

function jpegDimensions(bytes: Buffer): ImageDimensions | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined

  let offset = 2
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined
    while (bytes[offset] === 0xff) offset++
    if (offset >= bytes.length) return undefined
    const marker = bytes[offset++]
    if (marker === 0xd9 || marker === 0xda) return undefined
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
    if (offset + 2 > bytes.length) return undefined
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) return undefined
    if (jpegFrameMarkers.has(marker)) {
      if (length < 8) return undefined
      const height = bytes.readUInt16BE(offset + 3)
      const width = bytes.readUInt16BE(offset + 5)
      if (!width || !height) return undefined
      return { width, height }
    }
    offset += length
  }
  return undefined
}

function gifDimensions(bytes: Buffer): ImageDimensions | undefined {
  if (bytes.length < 10) return undefined
  const signature = bytes.toString("ascii", 0, 6)
  if (signature !== "GIF87a" && signature !== "GIF89a") return undefined
  const width = bytes.readUInt16LE(6)
  const height = bytes.readUInt16LE(8)
  if (!width || !height) return undefined
  return { width, height }
}

function webpDimensions(bytes: Buffer): ImageDimensions | undefined {
  if (bytes.length < 30 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP")
    return undefined
  const chunk = bytes.toString("ascii", 12, 16)
  if (chunk === "VP8X") {
    const width = bytes.readUIntLE(24, 3) + 1
    const height = bytes.readUIntLE(27, 3) + 1
    return { width, height }
  }
  if (chunk === "VP8 ") {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined
    const width = bytes.readUInt16LE(26) & 0x3fff
    const height = bytes.readUInt16LE(28) & 0x3fff
    if (!width || !height) return undefined
    return { width, height }
  }
  if (chunk === "VP8L") {
    if (bytes[20] !== 0x2f) return undefined
    const width = 1 + (bytes[21] | ((bytes[22] & 0x3f) << 8))
    const height = 1 + ((bytes[22] >> 6) | (bytes[23] << 2) | ((bytes[24] & 0x0f) << 10))
    return { width, height }
  }
  return undefined
}

function bmpDimensions(bytes: Buffer): ImageDimensions | undefined {
  if (bytes.length < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return undefined
  if (bytes.readUInt32LE(14) < 40) return undefined
  const width = bytes.readInt32LE(18)
  const height = Math.abs(bytes.readInt32LE(22))
  if (!width || !height) return undefined
  return { width, height }
}

const dimensionMimes = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif", "image/bmp"])

export function supportsImageDimensions(mime: string) {
  return dimensionMimes.has(mime.split(";", 1)[0]?.toLowerCase() ?? "")
}

export function canonicalImageMime(mime: string) {
  const normalized = mime.split(";", 1)[0]?.toLowerCase() ?? ""
  if (normalized === "image/jpg") return "image/jpeg"
  return normalized
}

// Reads dimensions from container headers only. This deliberately avoids image
// pixel decoding so normal, in-limit images stay on a cheap allocation-free path.
export function imageDimensions(mime: string, bytes: Buffer): ImageDimensions | undefined {
  const normalized = canonicalImageMime(mime)
  if (normalized === "image/png") return pngDimensions(bytes)
  if (normalized === "image/jpeg") return jpegDimensions(bytes)
  if (normalized === "image/webp") return webpDimensions(bytes)
  if (normalized === "image/gif") return gifDimensions(bytes)
  if (normalized === "image/bmp") return bmpDimensions(bytes)
  return undefined
}

function safeDimensions(mime: string, bytes: Buffer): ImageDimensions | undefined {
  const dimensions = imageDimensions(mime, bytes)
  if (!dimensions || dimensions.width * dimensions.height > MAX_DECODE_IMAGE_PIXELS) return undefined
  return dimensions
}

export function jpegMemoryBudget(dimensions: ImageDimensions) {
  // jpeg-js accounts DCT blocks, component planes, color conversion buffers and
  // the RGBA result against this value. Scale the guard with the actual image
  // while retaining the former 512 MiB hard ceiling against compressed bombs.
  return Math.min(
    MAX_JPEG_DECODE_MEMORY_MB,
    Math.max(32, Math.ceil((dimensions.width * dimensions.height * 24) / 1024 / 1024)),
  )
}

// jpeg-js understands JPEG; pngjs understands PNG. BMP is decoded here so
// vendor-unsupported still-decodable formats can be transcoded to PNG. GIF and
// WebP have no pixel decoder in this module — callers validate them from headers.
function decode(mime: string, bytes: Buffer): Pixels | undefined {
  const normalized = canonicalImageMime(mime)
  if (normalized === "image/jpeg") {
    const dimensions = safeDimensions(normalized, bytes)
    if (!dimensions) return undefined
    const out = jpeg.decode(bytes, {
      useTArray: true,
      maxResolutionInMP: MAX_DECODE_IMAGE_PIXELS / 1_000_000,
      maxMemoryUsageInMB: jpegMemoryBudget(dimensions),
    })
    return { data: out.data, width: out.width, height: out.height }
  }
  if (normalized === "image/png") {
    if (!safeDimensions(normalized, bytes)) return undefined
    const png = PNG.sync.read(bytes)
    return { data: png.data, width: png.width, height: png.height }
  }
  if (normalized === "image/bmp") return decodeBmp(bytes)
  return undefined
}

function decodeBmp(bytes: Buffer): Pixels | undefined {
  const dimensions = safeDimensions("image/bmp", bytes)
  if (!dimensions || bytes.length < 54 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return undefined
  const dataOffset = bytes.readUInt32LE(10)
  const dibSize = bytes.readUInt32LE(14)
  if (dibSize < 40) return undefined
  const width = bytes.readInt32LE(18)
  const heightSigned = bytes.readInt32LE(22)
  const height = Math.abs(heightSigned)
  const topDown = heightSigned < 0
  const planes = bytes.readUInt16LE(26)
  const bpp = bytes.readUInt16LE(28)
  const compression = bytes.readUInt32LE(30)
  if (planes !== 1 || compression !== 0) return undefined
  if (bpp !== 24 && bpp !== 32) return undefined
  if (!width || !height) return undefined
  const rowBytes = Math.floor((bpp * width + 31) / 32) * 4
  if (dataOffset + rowBytes * height > bytes.length) return undefined
  const pixels = Buffer.alloc(width * height * 4)
  const bytesPerPixel = bpp / 8
  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y
    const rowStart = dataOffset + srcY * rowBytes
    for (let x = 0; x < width; x++) {
      const si = rowStart + x * bytesPerPixel
      const di = (y * width + x) * 4
      pixels[di] = bytes[si + 2] ?? 0
      pixels[di + 1] = bytes[si + 1] ?? 0
      pixels[di + 2] = bytes[si] ?? 0
      pixels[di + 3] = bpp === 32 ? (bytes[si + 3] ?? 255) : 255
    }
  }
  return { data: pixels, width, height }
}

function encodePng(pixels: Pixels) {
  const png = new PNG({ width: pixels.width, height: pixels.height })
  const src = pixels.data instanceof Buffer ? pixels.data : Buffer.from(pixels.data)
  src.copy(png.data)
  return PNG.sync.write(png)
}

function transcodeToPng(mime: string, bytes: Buffer) {
  let pixels: Pixels | undefined
  try {
    pixels = decode(mime, bytes)
  } catch {
    return undefined
  }
  if (!pixels) return undefined
  return encodePng(pixels)
}

export function verifyImage(mime: string, bytes: Buffer) {
  const dimensions = imageDimensions(mime, bytes)
  return Boolean(dimensions && dimensions.width * dimensions.height <= MAX_DECODE_IMAGE_PIXELS)
}

export function vendorAcceptsImageMime(model: Provider.Model, mime: string) {
  const declaration = modelDeclaration(model, "image")
  if (declaration.support !== "supported") return false
  if (declaration.mimeTypes === "any") return true
  return declaration.mimeTypes.some((item) => canonicalImageMime(item) === mime)
}

const TRANSCODEABLE = new Set(["image/bmp", "image/png", "image/jpeg"])

// Sniff the real container type, verify vendor-supported bytes, and transcode
// vendor-unsupported but decodable formats (BMP) to PNG. Corrupt images throw
// ImageInputError and are never forwarded to the provider.
export function prepareImage(bytes: Buffer, claimedMime: string | undefined, model: Provider.Model) {
  if (bytes.length === 0) {
    throw new ImageInputError({
      reason: "empty",
      mime: claimedMime,
      message: EMPTY_IMAGE_MESSAGE,
    })
  }

  const claimed = canonicalImageMime(claimedMime ?? "")
  const mime = canonicalImageMime(sniffAttachmentMime(bytes, claimed || "application/octet-stream")) || claimed
  if (vendorAcceptsImageMime(model, mime)) {
    if (!verifyImage(mime, bytes)) {
      throw new ImageInputError({ reason: "corrupt", mime, message: CORRUPT_IMAGE_MESSAGE })
    }
    return { mime, bytes }
  }

  const pngAccepted = vendorAcceptsImageMime(model, "image/png")
  if (pngAccepted) {
    const png = transcodeToPng(mime, bytes)
    if (png) return { mime: "image/png", bytes: png }
  }

  const corrupt = pngAccepted && TRANSCODEABLE.has(mime)
  throw new ImageInputError({
    reason: corrupt ? "corrupt" : "unsupported",
    mime,
    message: corrupt ? CORRUPT_IMAGE_MESSAGE : unsupportedImageMessage(mime || "unknown"),
  })
}

// Area-averaging (box filter) downscale of an RGBA buffer. Pure JS, no dependency.
// Each destination pixel maps to a rectangular region of the source and takes the
// (alpha-weighted) average of every source pixel that overlaps it, instead of
// point-sampling a single source pixel like nearest-neighbor. This is the standard
// "BOX" resampling filter (cf. Pillow's Resampling.BOX) and dramatically reduces
// the aliasing/jagged-text artifacts nearest-neighbor produces when shrinking
// screenshots — important because the model still needs to read the result.
//
// Fractional source-pixel coverage at region edges is weighted by the overlap
// fraction, so the filter is continuous across scales rather than snapping to
// integer boundaries. RGB is averaged weighted by alpha (so fully-transparent
// pixels don't drag color toward black); alpha is a plain area average.
export function downscale(src: Pixels, scale: number): Pixels {
  const width = Math.max(1, Math.round(src.width * scale))
  const height = Math.max(1, Math.round(src.height * scale))
  // Upscaling / no-op: fall back to nearest-neighbor (area-averaging is a
  // downscale filter; callers here only ever pass scale <= 1).
  if (width >= src.width && height >= src.height) return nearest(src, width, height)

  const data = Buffer.alloc(width * height * 4)
  const xRatio = src.width / width
  const yRatio = src.height / height
  for (let dy = 0; dy < height; dy++) {
    const sy0 = dy * yRatio
    const sy1 = sy0 + yRatio
    const iy0 = Math.floor(sy0)
    const iy1 = Math.min(src.height, Math.ceil(sy1))
    for (let dx = 0; dx < width; dx++) {
      const sx0 = dx * xRatio
      const sx1 = sx0 + xRatio
      const ix0 = Math.floor(sx0)
      const ix1 = Math.min(src.width, Math.ceil(sx1))

      let rw = 0 // sum of (alpha * area) weights, for RGB
      let r = 0
      let g = 0
      let b = 0
      let aArea = 0 // sum of (alpha * area), for the alpha channel
      let area = 0 // sum of geometric overlap area
      for (let sy = iy0; sy < iy1; sy++) {
        const wy = Math.min(sy1, sy + 1) - Math.max(sy0, sy)
        if (wy <= 0) continue
        for (let sx = ix0; sx < ix1; sx++) {
          const wx = Math.min(sx1, sx + 1) - Math.max(sx0, sx)
          if (wx <= 0) continue
          const w = wx * wy
          const si = (sy * src.width + sx) * 4
          const a = src.data[si + 3] ?? 255
          const aw = a * w
          r += (src.data[si] ?? 0) * aw
          g += (src.data[si + 1] ?? 0) * aw
          b += (src.data[si + 2] ?? 0) * aw
          rw += aw
          aArea += aw
          area += w
        }
      }
      const di = (dy * width + dx) * 4
      // rw == 0 means the whole region was fully transparent: keep RGB at 0.
      data[di] = rw > 0 ? Math.round(r / rw) : 0
      data[di + 1] = rw > 0 ? Math.round(g / rw) : 0
      data[di + 2] = rw > 0 ? Math.round(b / rw) : 0
      data[di + 3] = area > 0 ? Math.round(aArea / area) : 255
    }
  }
  return { data, width, height }
}

// Nearest-neighbor resample to explicit target dimensions. Used only as the
// upscale/no-op fallback for downscale() above.
function nearest(src: Pixels, width: number, height: number): Pixels {
  const data = Buffer.alloc(width * height * 4)
  const xRatio = src.width / width
  const yRatio = src.height / height
  for (let y = 0; y < height; y++) {
    const sy = Math.min(src.height - 1, Math.floor(y * yRatio))
    for (let x = 0; x < width; x++) {
      const sx = Math.min(src.width - 1, Math.floor(x * xRatio))
      const si = (sy * src.width + sx) * 4
      const di = (y * width + x) * 4
      data[di] = src.data[si] ?? 0
      data[di + 1] = src.data[si + 1] ?? 0
      data[di + 2] = src.data[si + 2] ?? 0
      data[di + 3] = src.data[si + 3] ?? 255
    }
  }
  return { data, width, height }
}

// Re-encode oversized image bytes as JPEG below maxBytes. Always outputs JPEG
// (smaller than PNG for photos/screenshots and lets us trade quality for size).
// Returns { data (raw base64), mediaType } on success, or undefined if the
// format can't be decoded or we couldn't get under the limit — callers then
// strip the image to a text placeholder so a poison image can never wedge the
// session.
export function compressImage(
  mime: string,
  bytes: Buffer,
  maxBytes: number,
  maxDimension = Infinity,
): { data: string; mediaType: string } | undefined {
  let pixels: Pixels | undefined
  try {
    pixels = decode(mime, bytes)
  } catch {
    return undefined
  }
  if (!pixels) return undefined

  // Try progressively lower quality, then progressively smaller dimensions.
  // Each dimension halving cuts pixel count ~4x, so a handful of steps covers
  // even very large source images.
  const initialScale = Math.min(1, maxDimension / Math.max(pixels.width, pixels.height))
  const scales = [1, 0.75, 0.5, 0.35, 0.25, 0.15, 0.1].map((scale) => scale * initialScale)
  const qualities = [80, 60, 45, 30]
  for (const scale of scales) {
    const scaled = scale === 1 ? pixels : downscale(pixels, scale)
    for (const quality of qualities) {
      try {
        const encoded = jpeg.encode({ data: Buffer.from(scaled.data), width: scaled.width, height: scaled.height }, quality)
        if (encoded.data.length <= maxBytes) {
          return { data: Buffer.from(encoded.data).toString("base64"), mediaType: "image/jpeg" }
        }
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

// Shrink an attachment the caller already knows is over
// Flag.MIMOCODE_MAX_ATTACHMENT_SIZE (from stat or the base64 length, so the
// common under-limit case never pays for this). An image is recompressed to a
// JPEG under the limit; anything that cannot be shrunk — undecodable image
// formats, PDFs, audio, video — yields undefined and the caller drops it with
// a notice.
export function shrinkAttachment(mime: string, bytes: Buffer): { mime: string; base64: string } | undefined {
  if (!mime.startsWith("image/")) return undefined
  const shrunk = compressImage(mime, bytes, Flag.MIMOCODE_MAX_ATTACHMENT_SIZE)
  return shrunk ? { mime: shrunk.mediaType, base64: shrunk.data } : undefined
}
