import { Log } from "../util"
import path from "path"
import { Global } from "../global"
import { NamedError } from "@mimo-ai/shared/util/error"
import z from "zod"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import { Effect, Exit, FileSystem, Layer, Option, RcMap, Schema, Context, TxReentrantLock } from "effect"
import { Git } from "@/git"

const log = Log.create({ service: "storage" })

type Migration = (
  dir: string,
  fs: AppFileSystem.Interface,
  git: Git.Interface,
) => Effect.Effect<void, AppFileSystem.Error>

export const NotFoundError = NamedError.create(
  "NotFoundError",
  z.object({
    message: z.string(),
  }),
)

export type Error = AppFileSystem.Error | InstanceType<typeof NotFoundError>

const RootFile = Schema.Struct({
  path: Schema.optional(
    Schema.Struct({
      root: Schema.optional(Schema.String),
    }),
  ),
})

const SessionFile = Schema.Struct({
  id: Schema.String,
})

const MessageFile = Schema.Struct({
  id: Schema.String,
})

const DiffFile = Schema.Struct({
  additions: Schema.Number,
  deletions: Schema.Number,
})

const SummaryFile = Schema.Struct({
  id: Schema.String,
  projectID: Schema.String,
  summary: Schema.Struct({ diffs: Schema.Array(DiffFile) }),
})

const decodeRoot = Schema.decodeUnknownOption(RootFile)
const decodeSession = Schema.decodeUnknownOption(SessionFile)
const decodeMessage = Schema.decodeUnknownOption(MessageFile)
const decodeSummary = Schema.decodeUnknownOption(SummaryFile)

export interface Stat {
  readonly mtimeMs: number
  readonly size: number
  readonly ino: number
}

export interface Interface {
  readonly remove: (key: string[]) => Effect.Effect<void, AppFileSystem.Error>
  readonly read: <T>(key: string[]) => Effect.Effect<T, Error>
  readonly stat: (key: string[]) => Effect.Effect<Stat | undefined, Error>
  readonly update: <T>(key: string[], fn: (draft: T) => void) => Effect.Effect<T, Error>
  readonly write: <T>(key: string[], content: T) => Effect.Effect<void, AppFileSystem.Error>
  readonly writeWithStat: <T>(key: string[], content: T) => Effect.Effect<Stat | undefined, AppFileSystem.Error>
  readonly list: (prefix: string[]) => Effect.Effect<string[][], AppFileSystem.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Storage") {}

function file(dir: string, key: string[]) {
  return path.join(dir, ...key) + ".json"
}

function missing(err: unknown) {
  if (!err || typeof err !== "object") return false
  if ("code" in err && err.code === "ENOENT") return true
  if ("reason" in err && err.reason && typeof err.reason === "object" && "_tag" in err.reason) {
    return err.reason._tag === "NotFound"
  }
  return false
}

function parseMigration(text: string) {
  const value = Number.parseInt(text, 10)
  return Number.isNaN(value) ? 0 : value
}

function toStat(info: FileSystem.File.Info): Stat | undefined {
  if (Option.isNone(info.mtime) || Option.isNone(info.ino)) return undefined
  return {
    mtimeMs: info.mtime.value.getTime(),
    size: Number(info.size),
    ino: info.ino.value,
  }
}

function sameStat(a: Stat | undefined, b: Stat | undefined) {
  return Boolean(a && b && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino)
}

// Write to a sibling temp file, stat it before rename so the returned stat is bound strictly to
// this write (never another concurrent writer), then atomically replace `target`.
const writeAtomic = Effect.fnUntraced(function* (fs: AppFileSystem.Interface, target: string, content: string) {
  const tmp = `${target}.${crypto.randomUUID()}.tmp`
  return yield* Effect.gen(function* () {
    yield* fs.writeWithDirs(tmp, content)
    const info = yield* fs.stat(tmp)
    yield* fs.rename(tmp, target)
    return toStat(info)
  }).pipe(Effect.tapError(() => fs.remove(tmp).pipe(Effect.ignore)))
})

const MIGRATIONS: Migration[] = [
  Effect.fn("Storage.migration.1")(function* (dir: string, fs: AppFileSystem.Interface, git: Git.Interface) {
    const project = path.resolve(dir, "../project")
    if (!(yield* fs.isDir(project))) return
    const projectDirs = yield* fs.glob("*", {
      cwd: project,
      include: "all",
    })
    for (const projectDir of projectDirs) {
      const full = path.join(project, projectDir)
      if (!(yield* fs.isDir(full))) continue
      log.info(`migrating project ${projectDir}`)
      let projectID = projectDir
      let worktree = "/"

      if (projectID !== "global") {
        for (const msgFile of yield* fs.glob("storage/session/message/*/*.json", {
          cwd: full,
          absolute: true,
        })) {
          const json = decodeRoot(yield* fs.readJson(msgFile), { onExcessProperty: "preserve" })
          const root = Option.isSome(json) ? json.value.path?.root : undefined
          if (!root) continue
          worktree = root
          break
        }
        if (!worktree) continue
        if (!(yield* fs.isDir(worktree))) continue
        const result = yield* git.run(["rev-list", "--max-parents=0", "--all"], {
          cwd: worktree,
        })
        const [id] = result
          .text()
          .split("\n")
          .filter(Boolean)
          .map((x) => x.trim())
          .toSorted()
        if (!id) continue
        projectID = id

        yield* fs.writeWithDirs(
          path.join(dir, "project", projectID + ".json"),
          JSON.stringify(
            {
              id,
              vcs: "git",
              worktree,
              time: {
                created: Date.now(),
                initialized: Date.now(),
              },
            },
            null,
            2,
          ),
        )

        log.info(`migrating sessions for project ${projectID}`)
        for (const sessionFile of yield* fs.glob("storage/session/info/*.json", {
          cwd: full,
          absolute: true,
        })) {
          const dest = path.join(dir, "session", projectID, path.basename(sessionFile))
          log.info("copying", { sessionFile, dest })
          const session = yield* fs.readJson(sessionFile)
          const info = decodeSession(session, { onExcessProperty: "preserve" })
          yield* fs.writeWithDirs(dest, JSON.stringify(session, null, 2))
          if (Option.isNone(info)) continue
          log.info(`migrating messages for session ${info.value.id}`)
          for (const msgFile of yield* fs.glob(`storage/session/message/${info.value.id}/*.json`, {
            cwd: full,
            absolute: true,
          })) {
            const next = path.join(dir, "message", info.value.id, path.basename(msgFile))
            log.info("copying", {
              msgFile,
              dest: next,
            })
            const message = yield* fs.readJson(msgFile)
            const item = decodeMessage(message, { onExcessProperty: "preserve" })
            yield* fs.writeWithDirs(next, JSON.stringify(message, null, 2))
            if (Option.isNone(item)) continue

            log.info(`migrating parts for message ${item.value.id}`)
            for (const partFile of yield* fs.glob(`storage/session/part/${info.value.id}/${item.value.id}/*.json`, {
              cwd: full,
              absolute: true,
            })) {
              const out = path.join(dir, "part", item.value.id, path.basename(partFile))
              const part = yield* fs.readJson(partFile)
              log.info("copying", {
                partFile,
                dest: out,
              })
              yield* fs.writeWithDirs(out, JSON.stringify(part, null, 2))
            }
          }
        }
      }
    }
  }),
  Effect.fn("Storage.migration.2")(function* (dir: string, fs: AppFileSystem.Interface) {
    for (const item of yield* fs.glob("session/*/*.json", {
      cwd: dir,
      absolute: true,
    })) {
      const raw = yield* fs.readJson(item)
      const session = decodeSummary(raw, { onExcessProperty: "preserve" })
      if (Option.isNone(session)) continue
      const diffs = session.value.summary.diffs
      yield* fs.writeWithDirs(
        path.join(dir, "session_diff", session.value.id + ".json"),
        JSON.stringify(diffs, null, 2),
      )
      yield* fs.writeWithDirs(
        path.join(dir, "session", session.value.projectID, session.value.id + ".json"),
        JSON.stringify(
          {
            ...(raw as Record<string, unknown>),
            summary: {
              additions: diffs.reduce((sum, x) => sum + x.additions, 0),
              deletions: diffs.reduce((sum, x) => sum + x.deletions, 0),
            },
          },
          null,
          2,
        ),
      )
    }
  }),
  // Strip full-context patch text from legacy session_diff/*.json files once, mirroring
  // 20261214000000_summary_diffs_drop_patches for SQLite so switching back to an old session
  // never re-parses hundred-MB patch files. Malformed files are skipped.
  Effect.fn("Storage.migration.3")(function* (dir: string, fs: AppFileSystem.Interface) {
    const root = path.join(dir, "session_diff")
    if (!(yield* fs.isDir(root))) return
    const files = yield* fs.glob("*.json", { cwd: root, absolute: true })
    for (const item of files) {
      const before = yield* fs.stat(item).pipe(
        Effect.map(toStat),
        Effect.catch(() => Effect.succeed(undefined)),
      )
      if (!before) continue
      const text = yield* fs.readFileString(item).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!text || !/"patch"\s*:\s*"[^"]/.test(text)) continue
      const parsed = yield* Effect.try({
        try: () => JSON.parse(text) as unknown,
        catch: () => undefined,
      }).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!Array.isArray(parsed)) continue
      let changed = false
      const next = parsed.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry
        const row = entry as Record<string, unknown>
        if (typeof row.patch !== "string" || row.patch === "") return entry
        changed = true
        return { ...row, patch: "" }
      })
      if (!changed) continue
      const tmp = `${item}.${crypto.randomUUID()}.tmp`
      yield* Effect.gen(function* () {
        yield* fs.writeWithDirs(tmp, JSON.stringify(next, null, 2))
        // Recheck stat right before replacing: if another writer updated the file while we were
        // parsing/stripping it, drop our temp file instead of clobbering the newer write.
        const after = yield* fs.stat(item).pipe(Effect.map(toStat))
        if (!sameStat(before, after)) {
          yield* fs.remove(tmp).pipe(Effect.ignore)
          return
        }
        yield* fs.rename(tmp, item)
      }).pipe(
        Effect.tapError(() => fs.remove(tmp).pipe(Effect.ignore)),
        Effect.catch((err) => {
          log.warn("failed to strip patches from legacy session_diff", { file: item, error: String(err) })
          return Effect.void
        }),
      )
    }
  }),
]

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const git = yield* Git.Service
    const locks = yield* RcMap.make({
      lookup: () => TxReentrantLock.make(),
      idleTimeToLive: 0,
    })
    const state = yield* Effect.cached(
      Effect.gen(function* () {
        const dir = path.join(Global.Path.data, "storage")
        const marker = path.join(dir, "migration")
        const migration = yield* fs.readFileString(marker).pipe(
          Effect.map(parseMigration),
          Effect.catchIf(missing, () => Effect.succeed(0)),
          Effect.orElseSucceed(() => 0),
        )
        for (let i = migration; i < MIGRATIONS.length; i++) {
          log.info("running migration", { index: i })
          const step = MIGRATIONS[i]!
          const exit = yield* Effect.exit(step(dir, fs, git))
          if (Exit.isFailure(exit)) {
            log.error("failed to run migration", { index: i, cause: exit.cause })
            break
          }
          yield* fs.writeWithDirs(marker, String(i + 1))
        }
        return { dir }
      }),
    )

    const fail = (target: string): Effect.Effect<never, InstanceType<typeof NotFoundError>> =>
      Effect.fail(new NotFoundError({ message: `Resource not found: ${target}` }))

    const wrap = <A>(target: string, body: Effect.Effect<A, AppFileSystem.Error>) =>
      body.pipe(Effect.catchIf(missing, () => fail(target)))

    const writeJson = Effect.fnUntraced(function* (target: string, content: unknown) {
      return yield* writeAtomic(fs, target, JSON.stringify(content, null, 2))
    })

    const withResolved = <A, E>(
      key: string[],
      fn: (target: string, rw: TxReentrantLock.TxReentrantLock) => Effect.Effect<A, E>,
    ): Effect.Effect<A, E | AppFileSystem.Error> =>
      Effect.scoped(
        Effect.gen(function* () {
          const target = file((yield* state).dir, key)
          return yield* fn(target, yield* RcMap.get(locks, target))
        }),
      )

    const remove: Interface["remove"] = Effect.fn("Storage.remove")(function* (key: string[]) {
      yield* withResolved(key, (target, rw) =>
        TxReentrantLock.withWriteLock(rw, fs.remove(target).pipe(Effect.catchIf(missing, () => Effect.void))),
      )
    })

    const read: Interface["read"] = <T>(key: string[]) =>
      Effect.gen(function* () {
        const value = yield* withResolved(key, (target, rw) =>
          TxReentrantLock.withReadLock(rw, wrap(target, fs.readJson(target))),
        )
        return value as T
      })

    const stat: Interface["stat"] = Effect.fn("Storage.stat")(function* (key: string[]) {
      return yield* withResolved(key, (target, rw) =>
        TxReentrantLock.withReadLock(rw, wrap(target, fs.stat(target)).pipe(Effect.map(toStat))),
      )
    })

    const update: Interface["update"] = <T>(key: string[], fn: (draft: T) => void) =>
      Effect.gen(function* () {
        const value = yield* withResolved(key, (target, rw) =>
          TxReentrantLock.withWriteLock(
            rw,
            Effect.gen(function* () {
              const content = yield* wrap(target, fs.readJson(target))
              fn(content as T)
              yield* writeJson(target, content)
              return content
            }),
          ),
        )
        return value as T
      })

    const write: Interface["write"] = (key: string[], content: unknown) =>
      Effect.gen(function* () {
        yield* withResolved(key, (target, rw) => TxReentrantLock.withWriteLock(rw, writeJson(target, content)))
      })

    const writeWithStat: Interface["writeWithStat"] = (key: string[], content: unknown) =>
      Effect.gen(function* () {
        return yield* withResolved(key, (target, rw) => TxReentrantLock.withWriteLock(rw, writeJson(target, content)))
      })

    const list: Interface["list"] = Effect.fn("Storage.list")(function* (prefix: string[]) {
      const dir = (yield* state).dir
      const cwd = path.join(dir, ...prefix)
      const result = yield* fs
        .glob("**/*.json", {
          cwd,
          include: "file",
        })
        .pipe(Effect.catch(() => Effect.succeed<string[]>([])))
      return result
        .map((x) => [...prefix, ...x.slice(0, -5).split(path.sep)])
        .toSorted((a, b) => a.join("/").localeCompare(b.join("/")))
    })

    return Service.of({
      remove,
      read,
      stat,
      update,
      write,
      writeWithStat,
      list,
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(AppFileSystem.defaultLayer), Layer.provide(Git.defaultLayer))
