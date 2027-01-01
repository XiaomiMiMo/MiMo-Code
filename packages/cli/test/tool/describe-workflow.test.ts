import { describe, expect, test } from "bun:test"
import { renderWorkflowCatalog } from "../../src/tool/registry"

describe("workflow catalog description", () => {
  test("lists deep-research without recommending a workflow", () => {
    const text = renderWorkflowCatalog()
    expect(text).toContain("deep-research")
    expect(text).toContain("Deep research")
    expect(text).not.toMatch(/When to use|invoke a built-in|workflow\(/i)
  })
})
