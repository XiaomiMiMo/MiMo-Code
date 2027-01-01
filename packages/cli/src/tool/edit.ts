import z from "zod"
import * as path from "path"
import { Effect, Semaphore } from "effect"
import * as Tool from "./tool"
import { LSP } from "../lsp"
import { createTwoFilesPatch, diffLines } from "diff"
import DESCRIPTION from "./edit.txt"
import { File } from "../file"
import { FileWatcher } from "../file/watcher"
import { Bus } from "../bus"
import { Format } from "../format"
import { Instance } from "../project/instance"
import { resolveFilePath } from "./read-common"
import { assertWriteAllowed, askEditUnlessMemory } from "./external-directory"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"

function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n")
}

function detectLineEnding(text: string): "\n" | "\r\n" {
  return text.includes("\r\n") ? "\r\n" : "\n"
}

function convertToLineEnding(text: string, ending: "\n" | "\r\n"): string {
  if (ending === "\n") return text
  return text.replaceAll("\n", "\r\n")
}

const NO_CHANGE = "No changes to make: old_string and new_string are exactly the same."
const NOT_FOUND = "String to replace not found in file."

function ambiguousMatch(count: number) {
  return new Error(
    `Found ${count} matches of the string to replace, but replace_all is false. Set replace_all to true to replace all occurrences, or provide more context to identify a single match.`,
  )
}

const locks = new Map<string, Semaphore.Semaphore>()

function lock(filePath: string) {
  const resolvedFilePath = AppFileSystem.resolve(filePath)
  const hit = locks.get(resolvedFilePath)
  if (hit) return hit

  const next = Semaphore.makeUnsafe(1)
  locks.set(resolvedFilePath, next)
  return next
}

const Parameters = z.strictObject({
  file_path: z.string(),
  old_string: z.string(),
  new_string: z.string(),
  replace_all: z.boolean().optional().meta({ default: false }),
})

export const EditTool = Tool.define(
  "edit",
  Effect.gen(function* () {
    const lsp = yield* LSP.Service
    const afs = yield* AppFileSystem.Service
    const format = yield* Format.Service
    const bus = yield* Bus.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: z.infer<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          if (!params.file_path) {
            throw new Error("file_path is required")
          }

          if (params.old_string === params.new_string) {
            throw new Error(NO_CHANGE)
          }

          const filePath = resolveFilePath(params.file_path, ctx)
          yield* assertWriteAllowed(ctx, filePath)

          let diff = ""
          let contentOld = ""
          let contentNew = ""
          yield* lock(filePath).withPermits(1)(
            Effect.gen(function* () {
              const info = yield* afs.stat(filePath).pipe(Effect.catch(() => Effect.succeed(undefined)))
              if (!info) throw new Error(`File ${filePath} not found`)
              if (info.type === "Directory") throw new Error(`Path is a directory, not a file: ${filePath}`)
              contentOld = yield* afs.readFileString(filePath)
              if (!params.old_string && contentOld) {
                throw new Error("old_string must not be empty for a non-empty file.")
              }

              const ending = detectLineEnding(contentOld)
              const old = convertToLineEnding(normalizeLineEndings(params.old_string), ending)
              const next = convertToLineEnding(normalizeLineEndings(params.new_string), ending)

              contentNew = old ? replace(contentOld, old, next, params.replace_all) : next

              diff = createTwoFilesPatch(
                filePath,
                filePath,
                normalizeLineEndings(contentOld),
                normalizeLineEndings(contentNew),
              )
              yield* askEditUnlessMemory(ctx, filePath, {
                patterns: [path.relative(Instance.worktree, filePath)],
                diff,
              })

              yield* afs.writeWithDirs(filePath, contentNew)
              yield* format.file(filePath)
              yield* bus.publish(File.Event.Edited, { file: filePath })
              yield* bus.publish(FileWatcher.Event.Updated, {
                file: filePath,
                event: "change",
              })
              contentNew = yield* afs.readFileString(filePath)
              diff = createTwoFilesPatch(
                filePath,
                filePath,
                normalizeLineEndings(contentOld),
                normalizeLineEndings(contentNew),
              )
            }).pipe(Effect.orDie),
          )

          const filediff = {
            file: filePath,
            patch: diff,
            additions: 0,
            deletions: 0,
          }
          for (const change of diffLines(contentOld, contentNew)) {
            if (change.added) filediff.additions += change.count || 0
            if (change.removed) filediff.deletions += change.count || 0
          }

          yield* ctx.metadata({
            metadata: {
              diff,
              filediff,
              diagnostics: {},
            },
          })

          yield* lsp.touchFile(filePath, true)
          const diagnostics = yield* lsp.diagnostics()

          return {
            metadata: {
              diagnostics,
              diff,
              filediff,
            },
            title: `${path.relative(Instance.worktree, filePath)}`,
            output: "Edit applied successfully.",
          }
        }),
    }
  }),
)

export function replace(content: string, oldString: string, newString: string, replaceAll = false): string {
  if (!oldString) throw new Error("old_string must not be empty.")
  if (oldString === newString) throw new Error(NO_CHANGE)
  const firstIndex = content.indexOf(oldString)
  if (firstIndex === -1) {
    throw new Error(NOT_FOUND)
  }
  if (replaceAll) {
    return content.replaceAll(oldString, () => newString)
  }
  let matches = 1
  for (let i = content.indexOf(oldString, firstIndex + 1); i !== -1; i = content.indexOf(oldString, i + 1)) {
    matches++
  }
  if (matches > 1) {
    throw ambiguousMatch(matches)
  }
  return content.substring(0, firstIndex) + newString + content.substring(firstIndex + oldString.length)
}
