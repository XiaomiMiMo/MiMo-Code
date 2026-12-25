import { expect, test } from "bun:test"
import { RETURN_STATUSES } from "../../src/actor/return-header"
import { DEFAULT_TIMEOUT_MS } from "../../src/actor/waiter"
import actor from "../../src/tool/actor.txt"
import exec from "../../src/tool/actor.exec.txt"

const prompt = actor.replace(/\s+/g, " ")

test("both surfaces require result verification even after execution completes", () => {
  for (const text of [prompt, exec]) {
    expect(text).toContain("Verify the result and any `reportedStatus` before marking work done")
  }
  const warning = prompt.split('executionState: "completed"')[1]?.split(".")[0]
  for (const status of RETURN_STATUSES.filter((value) => value !== "success")) {
    expect(warning).toContain(status)
  }
})

test("exec allows notification wakeup and reserves wait for dependencies", () => {
  expect(exec).toContain("Completion notifications can wake an idle session")
  expect(exec).toContain("`wait` only for required results")
})

test("task journaling and subagent messaging respect tool availability", () => {
  expect(prompt).toContain(
    "The runtime records progress automatically for writable agents when memory writes are enabled.",
  )
  expect(prompt).toContain("Subagents report via their final response")
  expect(prompt).toContain(
    'If Actor is available to a subagent, its only allowed action is `send` with `to_actor_id: "main"`',
  )
})

test("provider clarification only applies to a requested model", () => {
  expect(prompt).toContain("If a requested model's provider is unclear, ask the user which provider to use")
})

test("successful peer turns leave wait subject to its deadline", () => {
  expect(prompt).toContain(
    `A successful peer turn won't resolve \`wait\`, which times out after ${DEFAULT_TIMEOUT_MS / 60_000} minutes by default`,
  )
})
