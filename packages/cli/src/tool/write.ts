import z from "zod"
import * as path from "path"
import { Effect } from "effect"
import { PlatformError } from "effect/PlatformError"
import * as Tool from "./tool"
import { LSP } from "../lsp"
import { createTwoFilesPatch } from "diff"
import DESCRIPTION from "./write.txt"
import { Bus } from "../bus"
import { File } from "../file"
import { FileWatcher } from "../file/watcher"
import { Format } from "../format"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import { Instance } from "../project/instance"
import { assertWriteAllowed, askEditUnlessMemory } from "./external-directory"

const parameters = z.strictObject({
  file_path: z.string().describe("The absolute path to the file to write (must be absolute, not relative)"),
  content: z.string().describe("The content to write to the file"),
})

export const WriteTool = Tool.define(
  "write",
  Effect.gen(function* () {
    const lsp = yield* LSP.Service
    const fs = yield* AppFileSystem.Service
    const bus = yield* Bus.Service
    const format = yield* Format.Service

    return {
      description: DESCRIPTION,
      parameters,
      execute: (params: z.infer<typeof parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const filepath = params.file_path
          if (!path.isAbsolute(filepath)) return yield* Effect.fail(new Error("File path must be absolute."))
          yield* assertWriteAllowed(ctx, filepath)

          const stat = yield* fs.stat(filepath).pipe(
            Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.succeed(undefined)),
          )
          if (stat?.type === "Directory") return yield* Effect.fail(new Error("Path is a directory, not a file."))
          const exists = !!stat
          const contentOld = exists ? yield* fs.readFileString(filepath) : ""

          const preview = createTwoFilesPatch(filepath, filepath, contentOld, params.content)
          yield* askEditUnlessMemory(ctx, filepath, {
            patterns: [path.relative(Instance.worktree, filepath)],
            diff: preview,
          })

          yield* fs.writeWithDirs(filepath, params.content)
          yield* format.file(filepath)
          yield* bus.publish(File.Event.Edited, { file: filepath })
          yield* bus.publish(FileWatcher.Event.Updated, {
            file: filepath,
            event: exists ? "change" : "add",
          })
          const diff = createTwoFilesPatch(filepath, filepath, contentOld, yield* fs.readFileString(filepath))

          yield* lsp.touchFile(filepath, true)
          const diagnostics = yield* lsp.diagnostics()

          return {
            title: path.relative(Instance.worktree, filepath),
            metadata: {
              diagnostics,
              diff,
              filepath,
              exists,
            },
            output: "Wrote file successfully.",
          }
        }).pipe(
          Effect.mapError((error) => {
            if (!(error instanceof PlatformError)) return error
            if (error.reason._tag === "PermissionDenied") return new Error("Permission denied. Cannot write to this file.")
            if (error.reason._tag === "NotFound") return new Error("File or directory does not exist.")
            return new Error(error.reason.description ?? "Unable to write file.")
          }),
          Effect.orDie,
        ),
    }
  }),
)
