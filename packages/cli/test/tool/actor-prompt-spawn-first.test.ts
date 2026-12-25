import { describe, expect, test } from "bun:test"
import ACTOR_DESCRIPTION from "../../src/tool/actor.txt"

// Agents kept reaching for the BLOCKING `run` action because the tool prompt
// listed it first and used it in nearly every example, which silently killed
// parallelism. These assertions pin the spawn-first steering so it can't
// regress back into a run-first description.
describe("actor tool prompt steers to spawn first", () => {
  for (const [name, prompt] of [
    ["actor.txt", ACTOR_DESCRIPTION],
  ] as const) {
    describe(name, () => {
      test("names spawn as the default", () => {
        expect(prompt).toMatch(/spawn[^\n]*\bDEFAULT\b|\bDEFAULT\b[^\n]*spawn/i)
      })

      test("ties spawn to background + parallel work", () => {
        expect(prompt).toMatch(/background/i)
        expect(prompt).toMatch(/parallel/i)
      })

      test("marks run as blocking and as the exception", () => {
        expect(prompt).toMatch(/\brun\b[^\n]*\bBLOCK/i)
        expect(prompt).toMatch(/exception/i)
      })

      test("mentions the spawned-result collection pattern", () => {
        expect(prompt).toMatch(/wait/i)
        expect(prompt).toMatch(/status/i)
      })

      test("introduces spawn before run", () => {
        const firstSpawn = prompt.search(/\bspawn\b/i)
        const firstRun = prompt.search(/\brun\b/i)
        expect(firstSpawn).toBeGreaterThanOrEqual(0)
        expect(firstSpawn).toBeLessThan(firstRun)
      })
    })
  }

  test("specifies the operation wrapper and ID source without sample calls", () => {
    expect(ACTOR_DESCRIPTION).toContain("Wrap each action in an `operation` object")
    expect(ACTOR_DESCRIPTION).toContain("Always use IDs returned by previous calls")
    expect(ACTOR_DESCRIPTION).not.toMatch(/^## Examples|"operation"\s*:/m)
  })
})
