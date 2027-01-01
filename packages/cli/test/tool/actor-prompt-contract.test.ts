import { expect, test } from "bun:test"
import { RETURN_STATUSES } from "../../src/actor/return-header"
import { DEFAULT_TIMEOUT_MS } from "../../src/actor/waiter"
import actor from "../../src/tool/actor.txt"

const prompt = actor.replace(/\s+/g, " ")

test("the actor description explains launch and control semantics without choosing an action", () => {
  expect(prompt).toContain("`spawn` starts background work")
  expect(prompt).toContain("`run` blocks")
  expect(prompt).toContain("`operation`")
  expect(prompt).toContain("`actor_id`")
  expect(prompt).toContain("Completion notifications can wake an idle session")
  expect(prompt).toContain("`send` within the same session")
  expect(prompt).not.toMatch(/use `spawn`|prefer |task_id|`task`|task tool|only for required results/i)
})

test("execution completion and reported outcome are distinct", () => {
  expect(prompt).toContain("`reportedStatus`")
  const warning = prompt.split('executionState: "completed"')[1]?.split(".")[0]
  for (const status of RETURN_STATUSES.filter((value) => value !== "success")) {
    expect(warning).toContain(status)
  }
})

test("provider clarification only applies to a requested model", () => {
  expect(prompt).toContain("If a requested model's provider is unclear, ask the user which provider to use")
})

test("successful peer turns leave wait subject to its deadline", () => {
  expect(prompt).toContain(
    `A successful peer turn won't resolve \`wait\`, which times out after ${DEFAULT_TIMEOUT_MS / 60_000} minutes by default`,
  )
})
