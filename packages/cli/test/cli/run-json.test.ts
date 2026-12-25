import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"
import { startScriptedLLMServer, textStopResponse, toolCallsResponse } from "../lib/scripted-llm-server"

async function run(responses: Parameters<typeof startScriptedLLMServer>[0], continueOnDeny = false) {
  await using home = await tmpdir()
  await using workspace = await tmpdir({ outsideGit: true })
  const server = startScriptedLLMServer(responses)
  try {
    const config = {
      model: "test/model",
      experimental: { continue_loop_on_deny: continueOnDeny },
      provider: {
        test: {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: server.origin + "/v1", apiKey: "example" },
          models: { model: { name: "example", limit: { context: 128000, output: 8000 } } },
        },
      },
    }
    const proc = Bun.spawn(
      [
        process.execPath,
        "run",
        "--conditions=browser",
        "src/index.ts",
        "run",
        "--format",
        "json",
        "--dir",
        workspace.path,
        "--title",
        "Example",
        "Inspect the workspace",
      ],
      {
        cwd: path.resolve(import.meta.dir, "../.."),
        env: {
          ...process.env,
          MIMOCODE_HOME: home.path,
          MIMOCODE_PURE: "true",
          MIMOCODE_CONFIG_CONTENT: JSON.stringify(config),
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30000,
      },
    )
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    const events = stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    return { code, events, stderr }
  } finally {
    await server.stop()
  }
}

test("run emits one terminal event per call even with identical inputs", async () => {
  const calls = ["call_one", "call_two"].map((id) => ({ id, name: "glob", args: '{"pattern":"*.ts"}' }))
  const result = await run([{ lines: toolCallsResponse(calls) }, { lines: textStopResponse("done") }])
  expect(result.code, result.stderr).toBe(0)
  const tools = result.events.filter((event) => event.type === "tool_use")
  expect(tools.map((event) => event.part.callID).sort()).toEqual(["call_one", "call_two"])
  expect(result.events.some((event) => event.type === "text" && event.part.text === "done")).toBe(true)
}, 40000)

test("run reports terminal provider rejection in JSON and exits unsuccessfully", async () => {
  const result = await run([{ status: 401, lines: [JSON.stringify({ error: { message: "test rejection" } })] }])
  expect(
    result.events.some((event) => event.type === "error" && event.error.name === "APIError"),
    result.stderr,
  ).toBe(true)
  expect(result.code).toBe(1)
}, 40000)

test("run accepts a successful parent reply after a child provider error", async () => {
  const args = JSON.stringify({
    operation: { action: "run", subagent_type: "explore", description: "Inspect example", prompt: "Find example" },
  })
  const result = await run([
    { lines: toolCallsResponse([{ id: "call_child", name: "actor", args }]) },
    { status: 401, lines: [JSON.stringify({ error: { message: "child rejection" } })] },
    { lines: textStopResponse("recovered") },
  ])
  expect(result.events.some((event) => event.type === "error" && event.error.name === "APIError")).toBe(true)
  expect(result.events.some((event) => event.type === "text" && event.part.text === "recovered")).toBe(true)
  expect(result.code, result.stderr).toBe(0)
}, 40000)

test("run identifies the actor for each message part in a shared session", async () => {
  const args = JSON.stringify({
    operation: { action: "run", subagent_type: "explore", description: "Inspect example", prompt: "Find example" },
  })
  const result = await run([
    { lines: toolCallsResponse([{ id: "call_child", name: "actor", args }]) },
    { lines: toolCallsResponse([{ id: "call_glob", name: "glob", args: '{"pattern":"*.ts"}' }]) },
    { lines: textStopResponse("child reply") },
    { lines: textStopResponse("parent reply") },
  ])
  expect(result.code, result.stderr).toBe(0)
  const parts = result.events.filter((event) => event.part)
  expect(new Set(parts.map((event) => event.sessionID)).size).toBe(1)
  expect(parts.map((event) => event.actorID)).toContain("explore-1")
  expect(parts.find((event) => event.part.callID === "call_glob")?.actorID).toBe("explore-1")
  expect(parts.find((event) => event.part.callID === "call_child")?.actorID).toBe("main")
  expect(parts.find((event) => event.part.text === "child reply")?.actorID).toBe("explore-1")
  expect(parts.find((event) => event.part.text === "parent reply")?.actorID).toBe("main")
  expect(parts.every((event) => ["main", "explore-1"].includes(event.actorID))).toBe(true)
}, 40000)

test("run exits unsuccessfully when auto-rejection stops the turn", async () => {
  const args = JSON.stringify({ command: "rm example.tmp", description: "Remove a temporary file" })
  const result = await run([{ lines: toolCallsResponse([{ id: "call_delete", name: "bash", args }]) }])
  expect(result.stderr).toContain("auto-rejecting")
  expect(result.events.some((event) => event.type === "tool_use" && event.part.state.status === "error")).toBe(true)
  expect(result.code).toBe(1)
}, 40000)

test("run accepts a final reply after recovering from auto-rejection", async () => {
  const args = JSON.stringify({ command: "rm example.tmp", description: "Remove a temporary file" })
  const result = await run(
    [
      { lines: toolCallsResponse([{ id: "call_delete", name: "bash", args }]) },
      { lines: textStopResponse("Skipped deletion") },
    ],
    true,
  )
  expect(result.stderr).toContain("auto-rejecting")
  expect(result.events.some((event) => event.part?.text === "Skipped deletion")).toBe(true)
  expect(result.code).toBe(0)
}, 40000)
