import type { JSONSchema7 } from "@ai-sdk/provider"
import { jsonSchema } from "ai"
import { isPlainRecord, isRecord } from "./record"

export function describeToolInputType(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value)
    if (proto && proto !== Object.prototype) {
      const ctor = (value as { constructor?: { name?: unknown } }).constructor
      if (typeof ctor?.name === "string" && ctor.name) return ctor.name
      return "non-plain object"
    }
    return "object"
  }
  return typeof value
}

export function schemaExpectsObject(schema: JSONSchema7 | undefined): boolean {
  if (!schema) return false
  if (schema.type === "object") return true
  if (Array.isArray(schema.type)) {
    return schema.type.length === 1 && schema.type[0] === "object"
  }
  if (typeof schema.type === "string") return false
  if (schema.enum !== undefined || schema.const !== undefined || schema.$ref !== undefined) {
    return false
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = schema[key]
    if (Array.isArray(branches) && branches.length > 0) {
      return branches.every((branch) => isRecord(branch) && schemaExpectsObject(branch as JSONSchema7))
    }
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    if (schema.allOf.some((branch) => isRecord(branch) && schemaExpectsObject(branch as JSONSchema7))) {
      return true
    }
  }
  return (
    schema.properties !== undefined ||
    schema.additionalProperties !== undefined ||
    schema.patternProperties !== undefined ||
    schema.required !== undefined
  )
}

export function validateObjectToolInput(
  value: unknown,
): { success: true; value: Record<string, unknown> } | { success: false; error: Error } {
  if (isPlainRecord(value)) return { success: true, value }
  return {
    success: false,
    error: new Error(`Expected JSON object for tool input, received ${describeToolInputType(value)}`),
  }
}

export function toolJsonSchema<T = unknown>(schema: JSONSchema7) {
  return schemaExpectsObject(schema)
    ? jsonSchema<T>(schema, {
        validate: validateObjectToolInput as (
          value: unknown,
        ) => { success: true; value: T } | { success: false; error: Error },
      })
    : jsonSchema<T>(schema)
}

export function coerceToolInputRecord(input: unknown): Record<string, unknown> {
  if (isPlainRecord(input)) return input
  if (input === undefined) return {}
  if (typeof input === "string" || typeof input === "boolean" || input === null) {
    return { raw: input }
  }
  if (typeof input === "number") {
    return { raw: Number.isFinite(input) ? input : String(input) }
  }
  if (Array.isArray(input)) {
    return { raw: input }
  }
  if (typeof input === "bigint" || typeof input === "symbol" || typeof input === "function") {
    return { raw: String(input) }
  }
  return { raw: Object.prototype.toString.call(input) }
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  })
}

export function hasForbiddenPrototypeKey(value: unknown, seen = new Set<unknown>()): boolean {
  if (!value || typeof value !== "object") return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenPrototypeKey(item, seen))
  }
  if (Object.hasOwn(value, "__proto__")) return true
  if (Object.hasOwn(value, "constructor")) {
    const ctor = (value as Record<string, unknown>).constructor
    if (ctor && typeof ctor === "object" && Object.hasOwn(ctor, "prototype")) return true
  }
  for (const entry of Object.values(value)) {
    if (hasForbiddenPrototypeKey(entry, seen)) return true
  }
  return false
}

/**
 * Collapse PascalCase, camelCase, snake_case, and kebab-case to one comparable
 * token. With `ignoreCase` off, separators are still stripped but letter case
 * is preserved, so `apply-patch` and `apply_patch` share a token while
 * `applyPatch` does not.
 */
export function canonical(name: string, ignoreCase = true): string {
  const collapsed = name.replace(/[-_\s]+/g, "")
  return ignoreCase ? collapsed.toLowerCase() : collapsed
}

export function schemaPropertyKeys(schema: JSONSchema7): string[] {
  if (!isRecord(schema.properties)) return []
  return Object.keys(schema.properties)
}

function combinedSchemas(schema: JSONSchema7): JSONSchema7[] {
  const out: JSONSchema7[] = []
  for (const key of ["allOf", "anyOf", "oneOf"] as const) {
    const branch = schema[key]
    if (!Array.isArray(branch)) continue
    for (const entry of branch) {
      if (typeof entry === "object" && entry !== null) out.push(entry as JSONSchema7)
    }
  }
  return out
}

function normalizeValue(value: unknown, schema: JSONSchema7 | undefined): unknown {
  if (!schema) return value

  if (Array.isArray(value)) {
    const items = schema.items
    const itemSchema =
      typeof items === "object" && items !== null && !Array.isArray(items) ? (items as JSONSchema7) : undefined
    if (!itemSchema) return value
    return value.map((entry) => normalizeValue(entry, itemSchema))
  }

  if (isRecord(value)) return normalizeInput(value, schema)

  return value
}

/** Remap object keys to the schema's canonical property names, recursively. */
export function normalizeInput(input: unknown, schema: JSONSchema7): unknown {
  if (!isRecord(input)) return input

  const propertyKeys = schemaPropertyKeys(schema)
  const combinedBranches = combinedSchemas(schema)
  if (propertyKeys.length === 0 && combinedBranches.length === 0) return input

  const properties = isRecord(schema.properties) ? schema.properties : {}
  const byCanonical = new Map(propertyKeys.map((key) => [canonical(key), key]))
  const propertyKeySet = new Set(propertyKeys)
  const exactKeys = new Set<string>()
  const normalized: Record<string, unknown> = {}

  const childSchemaFor = (key: string): JSONSchema7 | undefined => {
    const propertySchema = properties[key]
    return typeof propertySchema === "object" && propertySchema !== null ? (propertySchema as JSONSchema7) : undefined
  }

  // Pass 1: exact matches always win over aliases regardless of iteration order.
  for (const [key, value] of Object.entries(input)) {
    if (key === "__proto__") continue
    if (!propertyKeySet.has(key)) continue
    setOwnProperty(normalized, key, normalizeValue(value, childSchemaFor(key)))
    exactKeys.add(key)
  }

  // Pass 2: alias keys only fill slots not claimed by an exact match.
  for (const [key, value] of Object.entries(input)) {
    if (key === "__proto__") continue
    if (propertyKeySet.has(key)) continue
    const resolvedKey = byCanonical.get(canonical(key))
    if (resolvedKey) {
      if (exactKeys.has(resolvedKey) || Object.hasOwn(normalized, resolvedKey)) continue
      setOwnProperty(normalized, resolvedKey, normalizeValue(value, childSchemaFor(resolvedKey)))
      continue
    }
    setOwnProperty(normalized, key, value)
  }

  // Recurse into combinator branches (allOf/anyOf/oneOf) so nested properties
  // declared via composition are also normalized.
  let result: Record<string, unknown> = normalized
  for (const branch of combinedBranches) {
    const next = normalizeInput(result, branch)
    if (isRecord(next)) result = next
  }

  return result
}

// Repair `\uXXXX` escapes whose 4 hex digits were split by injected whitespace
// (e.g. a CJK char `\u7ed1` arriving as `\u7 ed1` when a streaming/router
// boundary cuts the 6-char escape and rejoins it with a space). We walk each
// `\u`, then pull the next 4 hex digits, tolerating whitespace between them, and
// re-emit a clean `\uXXXX`. Anything that isn't a recoverable 4-hex escape is
// left byte-for-byte unchanged so valid content and other escapes are untouched.
function repairUnicodeEscapes(input: string): string {
  if (!input.includes("\\u")) return input
  let out = ""
  let i = 0
  while (i < input.length) {
    const ch = input[i]
    if (ch !== "\\") {
      out += ch
      i++
      continue
    }
    const next = input[i + 1]
    // Preserve escaped backslash so `\\u...` (a literal backslash + u) is not
    // mistaken for a unicode escape.
    if (next === "\\") {
      out += "\\\\"
      i += 2
      continue
    }
    if (next !== "u") {
      out += ch
      i++
      continue
    }
    // Collect up to 4 hex digits after `\u`, skipping interleaved whitespace.
    let j = i + 2
    const hex: string[] = []
    while (j < input.length && hex.length < 4) {
      const c = input[j]
      if (/[0-9a-fA-F]/.test(c)) {
        hex.push(c)
        j++
        continue
      }
      if (/\s/.test(c)) {
        j++
        continue
      }
      break
    }
    if (hex.length === 4) {
      out += "\\u" + hex.join("")
      i = j
      continue
    }
    // Not a recoverable escape — leave the `\u` as-is and move on.
    out += ch
    i++
  }
  return out
}

export function parseToolInput(input: string): unknown {
  if (input.trim() === "") return {}
  try {
    return JSON.parse(input) as unknown
  } catch {
    const repaired = repairUnicodeEscapes(input)
    if (repaired !== input) {
      try {
        return JSON.parse(repaired) as unknown
      } catch {
        return input
      }
    }
    return input
  }
}

export function stringifyToolInput(input: unknown): string {
  return typeof input === "string" ? input : JSON.stringify(input)
}

export type RepairToolCallInput = {
  toolName: string
  input: string
  toolNames: readonly string[]
  getSchema: (toolName: string) => JSONSchema7 | PromiseLike<JSONSchema7>
}

export type RepairedToolCall = {
  toolName: string
  input: string
}

/** Repair argument keys (and the exec raw-source wrap) so AI SDK validation can succeed. */
export async function repairToolCall(input: RepairToolCallInput): Promise<RepairedToolCall | undefined> {
  if (!input.toolNames.includes(input.toolName)) return undefined

  const schema = await Promise.resolve(input.getSchema(input.toolName))
  const parsed = parseToolInput(input.input)
  if (hasForbiddenPrototypeKey(parsed)) return undefined
  const codeSchema = isRecord(schema.properties) ? schema.properties.code : undefined
  if (
    input.toolName === "exec" &&
    typeof parsed === "string" &&
    isRecord(codeSchema) &&
    codeSchema.type === "string"
  ) {
    return {
      toolName: input.toolName,
      input: JSON.stringify({ code: parsed }),
    }
  }
  const normalized = normalizeInput(parsed, schema)
  if (schemaExpectsObject(schema) && !isPlainRecord(normalized)) return undefined
  const repairedInput = stringifyToolInput(normalized)

  if (repairedInput === input.input) return undefined

  return {
    toolName: input.toolName,
    input: repairedInput,
  }
}
