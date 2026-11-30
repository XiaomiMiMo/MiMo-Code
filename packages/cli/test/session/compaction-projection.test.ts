import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  buildFileManifest,
  buildSummaryMessage,
  buildTail,
  selectOverflowReplay,
  shrinkLargeToolResults,
} from "../../src/session/compaction"
import { Token } from "../../src/util"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { ProviderTest } from "../fake/provider"

const sessionID = SessionID.make("ses_test")

function user(id: string, text: string): MessageV2.WithParts {
  return {
    info: {
      id: MessageID.make(id),
      sessionID,
      role: "user",
      time: { created: 1 },
      agent: "build",
      model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
    },
    parts: [
      {
        id: PartID.ascending(),
        sessionID,
        messageID: MessageID.make(id),
        type: "text",
        text,
      },
    ],
  }
}

function assistant(id: string, parentID: string, parts: MessageV2.Part[]): MessageV2.WithParts {
  return {
    info: {
      id: MessageID.make(id),
      sessionID,
      role: "assistant",
      parentID: MessageID.make(parentID),
      time: { created: 2 },
      modelID: ModelID.make("test"),
      providerID: ProviderID.make("test"),
      mode: "build",
      agent: "build",
      path: { cwd: "/repo", root: "/repo" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts,
  }
}

function tool(id: string, tool: string, input: Record<string, unknown>, output: string, metadata = {}) {
  return {
    id: PartID.ascending(),
    sessionID,
    messageID: MessageID.make(id),
    type: "tool",
    tool,
    callID: `call-${id}`,
    state: {
      status: "completed",
      input,
      output,
      title: tool,
      metadata,
      time: { start: 1, end: 2 },
    },
  } satisfies MessageV2.ToolPart
}

describe("compaction projection", () => {
  test("file manifest describes read ranges and write intent without file contents", () => {
    const messages = [
      assistant("msg_read", "msg_parent", [
        tool(
          "msg_read",
          "read",
          { file_path: "/repo/src/auth/token.ts", offset: 120, limit: 141 },
          "120: secret-content\n260: final-line\n\n(Showing lines 120-260 of 500)",
          { truncated: true },
        ),
      ]),
      assistant("msg_edit", "msg_parent", [
        tool("msg_edit", "edit", { file_path: "/repo/src/auth/token.ts", old_string: "a", new_string: "b" }, "ok"),
      ]),
      assistant("msg_write", "msg_parent", [
        tool("msg_write", "write", { file_path: "/repo/tests/auth.test.ts" }, "ok", { exists: false }),
        {
          id: PartID.ascending(),
          sessionID,
          messageID: MessageID.make("msg_write"),
          type: "patch",
          hash: "hash",
          files: ["/repo/tests/auth.test.ts"],
        },
      ]),
    ]

    const manifest = buildFileManifest(messages, { worktree: "/repo" })!
    expect(manifest).toContain("## Attachments")
    expect(manifest).toContain("<files-touched>")
    expect(manifest).toContain("src/auth/token.ts (read: lines 120-260, then edited)")
    expect(manifest).toContain("tests/auth.test.ts (written)")
    expect(manifest).not.toContain("tests/auth.test.ts (written, then edited)")
    expect(manifest).toContain("re-read any file you need before editing it")
    expect(manifest).not.toContain("secret-content")
  })

  test("tail keeps newest whole rounds and never cuts a round in half", async () => {
    const oldUser = user("msg_old_user", "x".repeat(4_000))
    const oldAssistant = assistant("msg_old_assistant", "msg_old_user", [])
    const newUser = user("msg_new_user", "new")
    const newAssistant = assistant("msg_new_assistant", "msg_new_user", [])
    const text = newUser.parts.find((part): part is MessageV2.TextPart => part.type === "text")!
    text.metadata = { internal_only: "x".repeat(4_000) }
    const tail = await Effect.runPromise(
      buildTail({
        messages: [oldUser, oldAssistant, newUser, newAssistant],
        model: ProviderTest.model(),
        budget: 300,
      }),
    )

    expect(tail.map((message) => message.info.id)).toEqual([newUser.info.id, newAssistant.info.id])
    expect(JSON.stringify([newUser, newAssistant]).length).toBeGreaterThan(4_000)
  })

  test("large tool results become metadata-rich placeholders", () => {
    const message = assistant("msg_tool", "msg_parent", [
      tool("msg_tool", "read", { file_path: "/repo/large.log" }, "x".repeat(40_000)),
    ])
    const shrunk = shrinkLargeToolResults([message])[0].parts[0]
    expect(shrunk.type).toBe("tool")
    if (shrunk.type !== "tool" || shrunk.state.status !== "completed") return
    expect(shrunk.state.output).toContain("Tool result omitted during compaction: 10000 tokens")
    expect(shrunk.state.output).toContain('Re-run "read"')
    expect(shrunk.state.metadata.compaction_tail_shrunk_tokens).toBe(10_000)
  })

  test("summary wrapper records trigger and tail presence without an unreadable transcript path", () => {
    const message = buildSummaryMessage("## Goal\nShip it", "provider-overflow", true)
    expect(message).toContain('trigger="provider-overflow"')
    expect(message).toContain("Complete API rounds")
    expect(message).toContain("## Goal")
    expect(message).not.toContain("transcript-path")
    expect(message).not.toContain("mimocode.db")
  })
})

test("tail budgets native Responses images using the parent adapter", async () => {
  const model = ProviderTest.model()
  model.capabilities.input.image = true
  const part = tool("msg_image", "screenshot", {}, "Screenshot")
  const messages = [
    user("msg_user", "inspect"),
    assistant("msg_image", "msg_user", [
      {
        ...part,
        state: {
          ...part.state,
          attachments: [
            {
              id: PartID.ascending(),
              sessionID,
              messageID: MessageID.make("msg_image"),
              type: "file",
              mime: "image/png",
              url: "data:image/png;base64,AQID",
            },
          ],
        },
      },
    ]),
  ]
  const native = await MessageV2.toModelMessages(messages, model, { languageProvider: "openai.responses" })
  const fallback = await MessageV2.toModelMessages(messages, model)
  const budget = Token.estimate(JSON.stringify(native))
  expect(Token.estimate(JSON.stringify(fallback))).toBeGreaterThan(budget)
  expect(await Effect.runPromise(buildTail({ messages, model, budget, languageProvider: "openai.responses" }))).toEqual(
    messages,
  )
  expect(await Effect.runPromise(buildTail({ messages, model, budget, languageProvider: "openai.chat" }))).toEqual([])
})

describe("selectOverflowReplay", () => {
  function compactionBoundary(id: string): MessageV2.WithParts {
    return {
      info: {
        id: MessageID.make(id),
        sessionID,
        role: "user",
        time: { created: 3 },
        agent: "build",
        model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
      },
      parts: [
        {
          id: PartID.ascending(),
          sessionID,
          messageID: MessageID.make(id),
          type: "compaction",
          auto: true,
          overflow: true,
        },
      ],
    }
  }

  test("replays the last user message when earlier user history exists", () => {
    const u1 = user("msg_u1", "earlier")
    const a1 = assistant("msg_a1", "msg_u1", [
      { id: PartID.ascending(), sessionID, messageID: MessageID.make("msg_a1"), type: "text", text: "done" },
    ])
    const u2 = user("msg_u2", "latest request")
    const a2 = assistant("msg_a2", "msg_u2", [tool("msg_a2", "read", { file_path: "/repo/a.ts" }, "ok")])
    if (a2.info.role === "assistant") a2.info.finish = "tool-calls"
    const boundary = compactionBoundary("msg_boundary")

    const selected = selectOverflowReplay([u1, a1, u2, a2, boundary], boundary.info.id)
    expect(selected.replay?.info.id).toBe(u2.info.id)
    expect(selected.messages.map((m) => m.info.id)).toEqual([u1.info.id, a1.info.id])
  })

  test("skips replay when no earlier user exists before the last user message", () => {
    const u1 = user("msg_u1", "only user")
    const boundary = compactionBoundary("msg_boundary")
    const scoped = [u1, boundary]

    const selected = selectOverflowReplay(scoped, boundary.info.id)
    expect(selected.replay).toBeUndefined()
    expect(selected.messages).toEqual(scoped)
  })

  test("does not replay a synthetic-only user message", () => {
    const u1 = user("msg_u1", "earlier")
    const syntheticUser: MessageV2.WithParts = {
      ...user("msg_syn", "Continue if you have next steps"),
      parts: [
        {
          id: PartID.ascending(),
          sessionID,
          messageID: MessageID.make("msg_syn"),
          type: "text",
          synthetic: true,
          text: "Continue if you have next steps",
        },
      ],
    }
    const boundary = compactionBoundary("msg_boundary")
    const scoped = [u1, syntheticUser, boundary]

    const selected = selectOverflowReplay(scoped, boundary.info.id)
    expect(selected.replay).toBeUndefined()
    expect(selected.messages).toEqual(scoped)
  })
})

describe("projection replay hydration", () => {
  function projectedBoundary(id: string, summaryID: string, replayID: string, tail?: { start: string; end: string }): MessageV2.WithParts {
    return {
      info: {
        id: MessageID.make(id),
        sessionID,
        role: "user",
        time: { created: 3 },
        agent: "build",
        model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
      },
      parts: [
        {
          id: PartID.ascending(),
          sessionID,
          messageID: MessageID.make(id),
          type: "compaction",
          auto: true,
          overflow: true,
          projection: {
            version: 1,
            summary_message_id: MessageID.make(summaryID),
            summary: buildSummaryMessage("Summary body", "provider-overflow", Boolean(tail)),
            trigger: "provider-overflow",
            replay_message_id: MessageID.make(replayID),
            ...(tail ? { tail_start_id: MessageID.make(tail.start), tail_end_id: MessageID.make(tail.end) } : {}),
          },
        },
      ],
    }
  }

  test("filterCompacted hydrates trigger message with original text and media and is idempotent under toModelMessages", async () => {
    const u1 = user("msg_01", "earlier")
    const u2: MessageV2.WithParts = {
      ...user("msg_02", "inspect image"),
      parts: [
        {
          id: PartID.ascending(),
          sessionID,
          messageID: MessageID.make("msg_02"),
          type: "text",
          text: "inspect image",
        },
        {
          id: PartID.ascending(),
          sessionID,
          messageID: MessageID.make("msg_02"),
          type: "file",
          mime: "image/png",
          filename: "sample.png",
          url: "data:image/png;base64,AQID",
        },
      ],
    }
    const boundary = projectedBoundary("msg_03", "msg_04", "msg_02")
    const summary = assistant("msg_04", "msg_03", [
      { id: PartID.ascending(), sessionID, messageID: MessageID.make("msg_04"), type: "text", text: "Summary body" },
    ])
    if (summary.info.role === "assistant") summary.info.summary = true
    const trigger: MessageV2.WithParts = {
      ...user("msg_05", ""),
      parts: [
        {
          id: PartID.ascending(),
          sessionID,
          messageID: MessageID.make("msg_05"),
          type: "text",
          synthetic: true,
          ignored: true,
          metadata: { compaction_replay: "msg_02" },
          text: "",
        },
        {
          id: PartID.ascending(),
          sessionID,
          messageID: MessageID.make("msg_05"),
          type: "text",
          synthetic: true,
          text: "<system-reminder>env</system-reminder>",
        },
      ],
    }

    const full = [u1, u2, boundary, summary, trigger]
    // filterCompacted consumes reverse-chronological order.
    const filtered = MessageV2.filterCompacted([...full].reverse())
    expect(filtered.map((m) => m.info.id)).toEqual([boundary.info.id, summary.info.id, trigger.info.id])
    const hydrated = filtered[2]!
    expect(hydrated.parts.some((p) => p.type === "text" && p.text === "inspect image")).toBe(true)
    expect(hydrated.parts.some((p) => p.type === "file" && p.filename === "sample.png")).toBe(true)
    expect(hydrated.parts.some((p) => p.type === "text" && p.text === "<system-reminder>env</system-reminder>")).toBe(true)
    expect(hydrated.parts.some((p) => p.type === "text" && p.metadata?.compaction_replay)).toBe(false)

    // Idempotent when passed through toModelMessages (which calls compactionProjection again).
    const model = ProviderTest.model()
    model.capabilities.input.image = true
    const fromFiltered = await MessageV2.toModelMessages(filtered, model)
    const fromFull = await MessageV2.toModelMessages(full, model)
    expect(fromFiltered).toEqual(fromFull)
    const serialized = JSON.stringify(fromFiltered)
    expect(serialized).toContain("inspect image")
    expect(serialized).toContain("AQID")
    expect(serialized).toContain("env")
  })

  test("inserts replayed turn between summary and arrived steer when no trigger exists", async () => {
    const u1 = user("msg_01", "earlier")
    const u2 = user("msg_02", "original request")
    const boundary = projectedBoundary("msg_03", "msg_04", "msg_02", { start: "msg_05", end: "msg_05" })
    const summary = assistant("msg_04", "msg_03", [
      { id: PartID.ascending(), sessionID, messageID: MessageID.make("msg_04"), type: "text", text: "Summary body" },
    ])
    if (summary.info.role === "assistant") summary.info.summary = true
    const steer = user("msg_05", "arrived steer")

    const full = [u1, u2, boundary, summary, steer]
    const filtered = MessageV2.filterCompacted([...full].reverse())
    expect(filtered.map((m) => m.info.id)).toEqual([boundary.info.id, summary.info.id, u2.info.id, steer.info.id])

    const model = ProviderTest.model()
    const fromFiltered = await MessageV2.toModelMessages(filtered, model)
    const fromFull = await MessageV2.toModelMessages(full, model)
    expect(fromFiltered).toEqual(fromFull)
  })

  test("falls back silently when replay_message_id target is missing", async () => {
    const boundary = projectedBoundary("msg_03", "msg_04", "msg_missing")
    const summary = assistant("msg_04", "msg_03", [
      { id: PartID.ascending(), sessionID, messageID: MessageID.make("msg_04"), type: "text", text: "Summary body" },
    ])
    if (summary.info.role === "assistant") summary.info.summary = true
    const trigger: MessageV2.WithParts = {
      ...user("msg_05", ""),
      parts: [
        {
          id: PartID.ascending(),
          sessionID,
          messageID: MessageID.make("msg_05"),
          type: "text",
          synthetic: true,
          ignored: true,
          metadata: { compaction_replay: "msg_missing" },
          text: "",
        },
      ],
    }

    const filtered = MessageV2.filterCompacted([trigger, summary, boundary])
    expect(filtered.map((m) => m.info.id)).toEqual([boundary.info.id, summary.info.id, trigger.info.id])
    const modelMessages = await MessageV2.toModelMessages(filtered, ProviderTest.model())
    expect(modelMessages).toHaveLength(1)
    expect(JSON.stringify(modelMessages)).toContain("Summary body")
  })
})
