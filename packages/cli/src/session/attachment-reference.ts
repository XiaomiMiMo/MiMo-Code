// Indexing can recognize a blob reference without loading the file store or initializing Global.Path.
export const SCHEME = "mimo-blob:"
const REFERENCE = /^mimo-blob:\/\/([0-9a-f]{64})$/i

export function referenceOf(url: string) {
  return REFERENCE.exec(url)?.[1]?.toLowerCase()
}

export function isBlobUrl(url: string) {
  return referenceOf(url) !== undefined
}
