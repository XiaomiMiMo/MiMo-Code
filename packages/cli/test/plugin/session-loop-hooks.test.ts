import path from "path"
import { pathToFileURL } from "url"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Exit, Layer } from "effect"
import { Instance } from "../../src/project/instance"
import { Plugin } from "../../src/plugin"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { Log } from "../../src/util"
import { tmpdir } from "../fixture/fixture"
import { startScriptedLLMServer, textStopResponse } from "../lib/scripted-llm-server"

void Log.init({ print: false })

afterEach(async () => {
  await Instance.disposeAll()
})

function run<A, E>(fx: Effect.Effect<A, E, SessionPrompt.Service | Session.Service | Plugin.Service>) {
  return Effect.runPromise(
    fx.pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(SessionPrompt.defaultLayer, Session.defaultLayer, Plugin.defaultLayer)),
    ),
  )
}

describe("SessionPrompt session loop hooks", () => {
  test(
    "session.pre cancel aborts before LLM and fires session.post",
    async () => {
      await using tmp = await tmpdir({ git: true })
      const stub = startScriptedLLMServer([{ lines: textStopResponse("should not run") }])
      try {
        const file = path.join(tmp.path, "plugin.ts")
        await Bun.write(
          file,
          [
            "export default async () => ({",
            '  "session.pre": async (_input, output) => {',
            "    output.cancel = true",
            '    output.cancelReason = "blocked by test"',
            "  },",
            '  "session.post": async (input) => {',
            '    if (input.outcome !== "cancelled") throw new Error(`expected cancelled, got ${input.outcome}`)',
            "  },",
            "})",
            "",
          ].join("\n"),
        )
        await Bun.write(
          path.join(tmp.path, "mimocode.json"),
          JSON.stringify({
            $schema: "https://opencode.ai/config.json",
            plugin: [pathToFileURL(file).href],
            enabled_providers: ["alibaba"],
            provider: {
              alibaba: { options: { apiKey: "test-key", baseURL: `${stub.origin}/v1` } },
            },
            agent: { build: { model: "alibaba/qwen-plus" } },
          }),
        )

        const exit = await Instance.provide({
          directory: tmp.path,
          fn: () =>
            run(
              Effect.gen(function* () {
                const sessions = yield* Session.Service
                const prompt = yield* SessionPrompt.Service
                const session = yield* sessions.create({ title: "pre-cancel" })
                return yield* prompt
                  .prompt({
                    sessionID: session.id,
                    agent: "build",
                    parts: [{ type: "text", text: "hello" }],
                  })
                  .pipe(Effect.exit)
              }),
            ),
        })

        expect(Exit.isFailure(exit)).toBe(true)
        expect(stub.captures.length).toBe(0)
      } finally {
        await stub.stop()
      }
    },
    { timeout: 30_000 },
  )

  test(
    "fires pre/post session and userQuery hooks around a single LLM step",
    async () => {
      await using tmp = await tmpdir({ git: true })
      const stub = startScriptedLLMServer([{ lines: textStopResponse("hook answer") }])
      const markerPath = path.join(tmp.path, "hook-events.json")
      try {
        const file = path.join(tmp.path, "plugin.ts")
        await Bun.write(
          file,
          [
            "import * as fs from 'fs/promises'",
            `const MARKER = ${JSON.stringify(markerPath)}`,
            "async function push(label: string) {",
            "  let cur: string[] = []",
            "  try { cur = JSON.parse(await fs.readFile(MARKER, 'utf8')) } catch {}",
            "  cur.push(label)",
            "  await fs.writeFile(MARKER, JSON.stringify(cur))",
            "}",
            "export default async () => ({",
            '  "session.pre": async (input) => { await push(`pre:${input.agentID}`) },',
            '  "session.userQuery.pre": async (input) => { await push(`query.pre:${input.step}:${input.query}`) },',
            '  "session.llm.request": async (input) => { await push(`llm.request:${input.trajectory.map((message) => message.role).join(",")}`) },',
          '  "session.userQuery.post": async (input) => { await push(`query.post:${input.step}:${input.finalText ?? ""}:${input.trajectory.length}`) },',
          '  "session.post": async (input) => { await push(`post:${input.outcome}:${input.finalText ?? ""}:${input.trajectory.length}`) },',
            "})",
            "",
          ].join("\n"),
        )
        await Bun.write(
          path.join(tmp.path, "mimocode.json"),
          JSON.stringify({
            $schema: "https://opencode.ai/config.json",
            plugin: [pathToFileURL(file).href],
            enabled_providers: ["alibaba"],
            provider: {
              alibaba: { options: { apiKey: "test-key", baseURL: `${stub.origin}/v1` } },
            },
            agent: { build: { model: "alibaba/qwen-plus" } },
          }),
        )

        await Instance.provide({
          directory: tmp.path,
          fn: () =>
            run(
              Effect.gen(function* () {
                const sessions = yield* Session.Service
                const prompt = yield* SessionPrompt.Service
                const session = yield* sessions.create({ title: "hook-order" })
                yield* prompt.prompt({
                  sessionID: session.id,
                  agent: "build",
                  parts: [{ type: "text", text: "What is the answer?" }],
                })
              }),
            ),
        })

        const events = JSON.parse(await Bun.file(markerPath).text()) as string[]
        expect(events[0]).toBe("pre:main")
        expect(events[1]).toMatch(/^query\.pre:1:/)
        expect(events[2]).toBe("llm.request:system,user")
        expect(events[3]).toMatch(/^query\.post:1:hook answer:\d+$/)
        expect(events[4]).toMatch(/^post:completed:hook answer:\d+$/)
        expect(Number(events[4]?.split(":").pop())).toBeGreaterThan(0)
        expect(stub.captures.length).toBe(1)
      } finally {
        await stub.stop()
      }
    },
    { timeout: 30_000 },
  )

  test(
    "userQuery.post preserves experimental.chat.messages.transform mutations while summarizing inline media",
    async () => {
      const stub = startScriptedLLMServer([{ lines: textStopResponse("transform answer") }])
      try {
        await using tmp = await tmpdir({ git: true })
        const capturePath = path.join(tmp.path, "post-trajectory.json")
        const file = path.join(tmp.path, "plugin.ts")
        await Bun.write(
          file,
          [
            "import * as fs from 'fs/promises'",
            `const CAPTURE = ${JSON.stringify(capturePath)}`,
            "export default async () => ({",
            '  "experimental.chat.messages.transform": async (_input, output) => {',
            "    for (const msg of output.messages) {",
            "      if (msg.info.role !== 'user') continue",
            "      msg.parts = msg.parts.map((part) =>",
            "        part.type === 'text' ? { ...part, text: `${part.text} [transformed]` } : part,",
            "      )",
            "    }",
            "  },",
            '  "session.userQuery.post": async (input) => {',
            "    await fs.writeFile(CAPTURE, JSON.stringify(input.trajectory))",
            "  },",
            "})",
            "",
          ].join("\n"),
        )
        await Bun.write(
          path.join(tmp.path, "mimocode.json"),
          JSON.stringify({
            $schema: "https://opencode.ai/config.json",
            plugin: [pathToFileURL(file).href],
            enabled_providers: ["alibaba"],
            provider: {
              alibaba: { options: { apiKey: "test-key", baseURL: `${stub.origin}/v1` } },
            },
            agent: { build: { model: "alibaba/qwen-plus" } },
          }),
        )

        const png1x1 =
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

        await Instance.provide({
          directory: tmp.path,
          fn: () =>
            run(
              Effect.gen(function* () {
                const plugin = yield* Plugin.Service
                expect(yield* plugin.hasHook("session.userQuery.post")).toBe(true)
                expect(yield* plugin.hasHook("session.llm.request")).toBe(false)
                const sessions = yield* Session.Service
                const prompt = yield* SessionPrompt.Service
                const session = yield* sessions.create({ title: "transform-trajectory" })
                yield* prompt.prompt({
                  sessionID: session.id,
                  agent: "build",
                  parts: [
                    { type: "text", text: "inspect" },
                    { type: "file", mime: "image/png", filename: "shot.png", url: png1x1 },
                  ],
                })
              }),
            ),
        })

        const trajectory = JSON.parse(await Bun.file(capturePath).text()) as Array<{
          role: string
          parts: Array<{ type: string; text?: string; url?: string }>
        }>
        const userEntry = trajectory.find((m) => m.role === "user")
        const assistantEntry = trajectory.find((m) => m.role === "assistant")
        expect(userEntry?.parts.some((p) => p.type === "text" && p.text === "inspect [transformed]")).toBe(true)
        expect(userEntry?.parts.some((p) => p.type === "file" && p.url === "[data-url:image/png:shot.png]")).toBe(true)
        expect(assistantEntry?.parts.some((p) => p.type === "text" && p.text === "transform answer")).toBe(true)
      } finally {
        await stub.stop()
      }
    },
    { timeout: 30_000 },
  )

  test(
    "userQuery.post still fires for a file hook hot-reloaded mid-step and summarizes stored media",
    async () => {
      const fs = await import("fs/promises")
      await using tmp = await tmpdir({
        git: true,
        init: async (dir) => {
          await fs.mkdir(path.join(dir, ".mimocode", "hooks"), { recursive: true })
        },
      })
      const capturePath = path.join(tmp.path, "late-post-trajectory.json")
      const stub = startScriptedLLMServer([
        {
          lines: textStopResponse("late hook answer"),
          beforeReply: async () => {
            await Bun.write(
              path.join(tmp.path, ".mimocode", "hooks", "late-post.ts"),
              [
                "import * as fs from 'fs/promises'",
                `const CAPTURE = ${JSON.stringify(capturePath)}`,
                "export default {",
                '  "session.userQuery.post": async (input) => {',
                "    await fs.writeFile(CAPTURE, JSON.stringify({ finalText: input.finalText, trajectory: input.trajectory }))",
                "  },",
                "}",
                "",
              ].join("\n"),
            )
            // Wait past FILE_HOOK_CHECK_INTERVAL_MS (500ms) so freshFileHooks picks up the new file at step exit.
            await Bun.sleep(650)
          },
        },
      ])
      try {
        await Bun.write(
          path.join(tmp.path, "mimocode.json"),
          JSON.stringify({
            $schema: "https://opencode.ai/config.json",
            enabled_providers: ["alibaba"],
            provider: {
              alibaba: { options: { apiKey: "test-key", baseURL: `${stub.origin}/v1` } },
            },
            agent: { build: { model: "alibaba/qwen-plus" } },
          }),
        )

        const png1x1 =
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

        await Instance.provide({
          directory: tmp.path,
          fn: () =>
            run(
              Effect.gen(function* () {
                const plugin = yield* Plugin.Service
                expect(yield* plugin.hasHook("session.userQuery.post")).toBe(false)
                const sessions = yield* Session.Service
                const prompt = yield* SessionPrompt.Service
                const session = yield* sessions.create({ title: "hot-reload-post" })
                yield* prompt.prompt({
                  sessionID: session.id,
                  agent: "build",
                  parts: [
                    { type: "text", text: "check late hook" },
                    { type: "file", mime: "image/png", filename: "late.png", url: png1x1 },
                  ],
                })
                expect(yield* plugin.hasHook("session.userQuery.post")).toBe(true)
              }),
            ),
        })

        const captured = JSON.parse(await Bun.file(capturePath).text()) as {
          finalText?: string
          trajectory: Array<{ role: string; parts: Array<{ type: string; text?: string; url?: string }> }>
        }
        expect(captured.finalText).toBe("late hook answer")
        const userEntry = captured.trajectory.find((m) => m.role === "user")
        const assistantEntry = captured.trajectory.find((m) => m.role === "assistant")
        expect(userEntry?.parts.some((p) => p.type === "file" && p.url === "[data-url:image/png:late.png]")).toBe(true)
        expect(assistantEntry?.parts.some((p) => p.type === "text" && p.text === "late hook answer")).toBe(true)
      } finally {
        await stub.stop()
      }
    },
    { timeout: 30_000 },
  )
})
