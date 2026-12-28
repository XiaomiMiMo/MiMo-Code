import { afterEach, describe, expect } from "bun:test"
import { Effect } from "effect"
import path from "path"
import { pathToFileURL } from "url"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { SessionPrompt } from "../../src/session/prompt"
import { Log } from "../../src/util"
import { provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { withEnv } from "../lib/env"
import { makeLayer, providerCfg, ref } from "../workflow/lib"

withEnv({ MIMOCODE_DISABLE_BUILTIN_SKILLS: "false" })

void Log.init({ print: false })

afterEach(async () => {
  await Instance.disposeAll()
})

const it = testEffect(makeLayer())

const LEGACY_DOC_REMINDER_HEADER = "The user's message attaches office document file(s)."

type RequestMessage = { role: string; content: unknown }
const isRequestMessage = (value: unknown): value is RequestMessage =>
  !!value && typeof value === "object" && "role" in value && typeof value.role === "string"
const usersOf = (request: { messages?: unknown }) =>
  JSON.stringify(
    (Array.isArray(request.messages) ? request.messages.filter(isRequestMessage) : []).filter(
      (message) => message.role === "user",
    ),
  )

const pdfAttachment = (dir: string, filename = "report.pdf") => ({
  type: "file" as const,
  mime: "application/pdf",
  filename,
  url: pathToFileURL(path.join(dir, filename)).href,
})

describe("office document attachments rely on the skill catalog without hardcoded reminders", () => {
  it.live("exposes allowed document skills only through the skill catalog, with no hardcoded reminder", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ dir, llm }) {
        yield* Effect.promise(() => Bun.write(path.join(dir, "report.pdf"), "%PDF-1.4\n%%EOF\n"))
        yield* llm.text("ok")

        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ title: "doc catalog allowed" })

        yield* prompt.prompt({
          sessionID: session.id,
          model: ref,
          parts: [
            { type: "text", text: "Summarize this PDF" },
            pdfAttachment(dir),
          ],
        })

        const request = (yield* llm.inputs)[0]
        const users = usersOf(request)
        expect(users).not.toContain(LEGACY_DOC_REMINDER_HEADER)
        expect(users).toContain("<name>pdf-official</name>")
      }),
      { git: true, config: providerCfg },
    ),
  )

  it.live("never leaks denied document skills into model context via /command @pdf or file parts", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ dir, llm }) {
        yield* Effect.promise(() => Bun.write(path.join(dir, "report.pdf"), "%PDF-1.4\n%%EOF\n"))
        yield* llm.text("ok")

        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ title: "doc catalog config denied" })

        yield* prompt.command({
          sessionID: session.id,
          command: "inspect-doc",
          arguments: "@report.pdf",
          model: `${ref.providerID}/${ref.modelID}`,
        })

        const request = (yield* llm.inputs)[0]
        const users = usersOf(request)
        expect(users).not.toContain(LEGACY_DOC_REMINDER_HEADER)
        expect(users).not.toContain("<name>pdf-official</name>")
        expect(users).not.toContain("pdf-official/SKILL.md")
      }),
      {
        git: true,
        config: (url) => ({
          ...providerCfg(url),
          command: {
            "inspect-doc": {
              template: "Inspect $ARGUMENTS",
            },
          },
          permission: {
            skill: {
              "pdf-official": "deny",
            },
          },
        }),
      },
    ),
  )

  it.live("respects session-level permission deny for document skills", () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* ({ dir, llm }) {
        yield* Effect.promise(() => Bun.write(path.join(dir, "report.pdf"), "%PDF-1.4\n%%EOF\n"))
        yield* llm.text("ok")

        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          title: "doc catalog session denied",
          permission: [{ permission: "skill", pattern: "pdf-official", action: "deny" }],
        })

        yield* prompt.prompt({
          sessionID: session.id,
          model: ref,
          parts: [
            { type: "text", text: "Read this PDF" },
            pdfAttachment(dir),
          ],
        })

        const request = (yield* llm.inputs)[0]
        const users = usersOf(request)
        expect(users).not.toContain(LEGACY_DOC_REMINDER_HEADER)
        expect(users).not.toContain("<name>pdf-official</name>")
        expect(users).not.toContain("pdf-official/SKILL.md")
        expect(users).toContain("<name>docx-official</name>")
      }),
      { git: true, config: providerCfg },
    ),
  )
})
