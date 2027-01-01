import { afterEach, describe, test, expect } from "bun:test"
import { Permission } from "../src/permission"
import { Config } from "../src/config"
import { Instance } from "../src/project/instance"
import { tmpdir } from "./fixture/fixture"
import { AppRuntime } from "../src/effect/app-runtime"

const load = () => AppRuntime.runPromise(Config.Service.use((svc) => svc.get()))

afterEach(async () => {
  await Instance.disposeAll()
})

describe("Permission.evaluate for permission.actor", () => {
  const createRuleset = (rules: Record<string, "allow" | "deny" | "ask">): Permission.Ruleset =>
    Object.entries(rules).map(([pattern, action]) => ({
      permission: "actor",
      pattern,
      action,
    }))

  test("returns ask when no match (default)", () => {
    expect(Permission.evaluate("actor", "code-reviewer", []).action).toBe("ask")
  })

  test("returns deny for explicit deny", () => {
    const ruleset = createRuleset({ "code-reviewer": "deny" })
    expect(Permission.evaluate("actor", "code-reviewer", ruleset).action).toBe("deny")
  })

  test("returns allow for explicit allow", () => {
    const ruleset = createRuleset({ "code-reviewer": "allow" })
    expect(Permission.evaluate("actor", "code-reviewer", ruleset).action).toBe("allow")
  })

  test("returns ask for explicit ask", () => {
    const ruleset = createRuleset({ "code-reviewer": "ask" })
    expect(Permission.evaluate("actor", "code-reviewer", ruleset).action).toBe("ask")
  })

  test("matches wildcard patterns with deny", () => {
    const ruleset = createRuleset({ "orchestrator-*": "deny" })
    expect(Permission.evaluate("actor", "orchestrator-fast", ruleset).action).toBe("deny")
    expect(Permission.evaluate("actor", "orchestrator-slow", ruleset).action).toBe("deny")
    expect(Permission.evaluate("actor", "general", ruleset).action).toBe("ask")
  })

  test("matches wildcard patterns with allow", () => {
    const ruleset = createRuleset({ "orchestrator-*": "allow" })
    expect(Permission.evaluate("actor", "orchestrator-fast", ruleset).action).toBe("allow")
    expect(Permission.evaluate("actor", "orchestrator-slow", ruleset).action).toBe("allow")
  })

  test("matches wildcard patterns with ask", () => {
    const ruleset = createRuleset({ "orchestrator-*": "ask" })
    expect(Permission.evaluate("actor", "orchestrator-fast", ruleset).action).toBe("ask")
    const globalRuleset = createRuleset({ "*": "ask" })
    expect(Permission.evaluate("actor", "code-reviewer", globalRuleset).action).toBe("ask")
  })

  test("later rules take precedence (last match wins)", () => {
    const ruleset = createRuleset({
      "orchestrator-*": "deny",
      "orchestrator-fast": "allow",
    })
    expect(Permission.evaluate("actor", "orchestrator-fast", ruleset).action).toBe("allow")
    expect(Permission.evaluate("actor", "orchestrator-slow", ruleset).action).toBe("deny")
  })

  test("matches global wildcard", () => {
    expect(Permission.evaluate("actor", "any-agent", createRuleset({ "*": "allow" })).action).toBe("allow")
    expect(Permission.evaluate("actor", "any-agent", createRuleset({ "*": "deny" })).action).toBe("deny")
    expect(Permission.evaluate("actor", "any-agent", createRuleset({ "*": "ask" })).action).toBe("ask")
  })
})

describe("Permission.disabled for actor tool", () => {
  // Note: The `disabled` function checks if a TOOL should be completely removed from the tool list.
  // It only disables a tool when there's a rule with `pattern: "*"` and `action: "deny"`.
  // It does NOT evaluate complex subagent patterns - those are handled at runtime by `evaluate`.
  const createRuleset = (rules: Record<string, "allow" | "deny" | "ask">): Permission.Ruleset =>
    Object.entries(rules).map(([pattern, action]) => ({
      permission: "actor",
      pattern,
      action,
    }))

  test("actor tool is disabled when global deny pattern exists (even with specific allows)", () => {
    // When "*": "deny" exists, the actor tool is disabled because the disabled() function
    // only checks for wildcard deny patterns - it doesn't consider that specific subagents might be allowed
    const ruleset = createRuleset({
      "orchestrator-*": "allow",
      "*": "deny",
    })
    const disabled = Permission.disabled(["actor", "bash", "read"], ruleset)
    // The actor tool IS disabled because there's a pattern: "*" with action: "deny"
    expect(disabled.has("actor")).toBe(true)
  })

  test("actor tool is disabled when global deny pattern exists (even with ask overrides)", () => {
    const ruleset = createRuleset({
      "orchestrator-*": "ask",
      "*": "deny",
    })
    const disabled = Permission.disabled(["actor"], ruleset)
    // The actor tool IS disabled because there's a pattern: "*" with action: "deny"
    expect(disabled.has("actor")).toBe(true)
  })

  test("actor tool is disabled when global deny pattern exists", () => {
    const ruleset = createRuleset({ "*": "deny" })
    const disabled = Permission.disabled(["actor"], ruleset)
    expect(disabled.has("actor")).toBe(true)
  })

  test("actor tool is NOT disabled when only specific patterns are denied (no wildcard)", () => {
    // The disabled() function only disables tools when pattern: "*" && action: "deny"
    // Specific subagent denies don't disable the actor tool - those are handled at runtime
    const ruleset = createRuleset({
      "orchestrator-*": "deny",
      general: "deny",
    })
    const disabled = Permission.disabled(["actor"], ruleset)
    // The actor tool is NOT disabled because no rule has pattern: "*" with action: "deny"
    expect(disabled.has("actor")).toBe(false)
  })

  test("actor tool is enabled when no actor rules exist (default ask)", () => {
    const disabled = Permission.disabled(["actor"], [])
    expect(disabled.has("actor")).toBe(false)
  })

  test("actor tool is NOT disabled when last wildcard pattern is allow", () => {
    // Last matching rule wins - if wildcard allow comes after wildcard deny, tool is enabled
    const ruleset = createRuleset({
      "*": "deny",
      "orchestrator-coder": "allow",
    })
    const disabled = Permission.disabled(["actor"], ruleset)
    // The disabled() function uses findLast and checks if the last matching rule
    // has pattern: "*" and action: "deny". In this case, the last rule matching
    // "actor" permission has pattern "orchestrator-coder", not "*", so not disabled
    expect(disabled.has("actor")).toBe(false)
  })
})

// Integration tests that load permissions from real config files
describe("permission.actor with real config files", () => {
  test("loads actor permissions from mimocode.json config", async () => {
    await using tmp = await tmpdir({
      git: true,
      config: {
        permission: {
          actor: {
            "*": "allow",
            "code-reviewer": "deny",
          },
        },
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const config = await load()
        const ruleset = Permission.fromConfig(config.permission ?? {})
        // general and orchestrator-fast should be allowed, code-reviewer denied
        expect(Permission.evaluate("actor", "general", ruleset).action).toBe("allow")
        expect(Permission.evaluate("actor", "orchestrator-fast", ruleset).action).toBe("allow")
        expect(Permission.evaluate("actor", "code-reviewer", ruleset).action).toBe("deny")
      },
    })
  })

  test("loads actor permissions with wildcard patterns from config", async () => {
    await using tmp = await tmpdir({
      git: true,
      config: {
        permission: {
          actor: {
            "*": "ask",
            "orchestrator-*": "deny",
          },
        },
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const config = await load()
        const ruleset = Permission.fromConfig(config.permission ?? {})
        // general and code-reviewer should be ask, orchestrator-* denied
        expect(Permission.evaluate("actor", "general", ruleset).action).toBe("ask")
        expect(Permission.evaluate("actor", "code-reviewer", ruleset).action).toBe("ask")
        expect(Permission.evaluate("actor", "orchestrator-fast", ruleset).action).toBe("deny")
      },
    })
  })

  test("evaluate respects actor permission from config", async () => {
    await using tmp = await tmpdir({
      git: true,
      config: {
        permission: {
          actor: {
            general: "allow",
            "code-reviewer": "deny",
          },
        },
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const config = await load()
        const ruleset = Permission.fromConfig(config.permission ?? {})
        expect(Permission.evaluate("actor", "general", ruleset).action).toBe("allow")
        expect(Permission.evaluate("actor", "code-reviewer", ruleset).action).toBe("deny")
        // Unspecified agents default to "ask"
        expect(Permission.evaluate("actor", "unknown-agent", ruleset).action).toBe("ask")
      },
    })
  })

  test("mixed permission config with actor and other tools", async () => {
    await using tmp = await tmpdir({
      git: true,
      config: {
        permission: {
          bash: "allow",
          edit: "ask",
          actor: {
            "*": "deny",
            general: "allow",
          },
        },
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const config = await load()
        const ruleset = Permission.fromConfig(config.permission ?? {})

        // Verify actor permissions
        expect(Permission.evaluate("actor", "general", ruleset).action).toBe("allow")
        expect(Permission.evaluate("actor", "code-reviewer", ruleset).action).toBe("deny")

        // Verify other tool permissions
        expect(Permission.evaluate("bash", "*", ruleset).action).toBe("allow")
        expect(Permission.evaluate("edit", "*", ruleset).action).toBe("ask")

        // Verify disabled tools
        const disabled = Permission.disabled(["bash", "edit", "actor"], ruleset)
        expect(disabled.has("bash")).toBe(false)
        expect(disabled.has("edit")).toBe(false)
        // actor is NOT disabled because disabled() uses findLast, and the last rule
        // matching "actor" permission is {pattern: "general", action: "allow"}, not pattern: "*"
        expect(disabled.has("actor")).toBe(false)
      },
    })
  })

  test("actor tool disabled when global deny comes last in config", async () => {
    await using tmp = await tmpdir({
      git: true,
      config: {
        permission: {
          actor: {
            general: "allow",
            "code-reviewer": "allow",
            "*": "deny",
          },
        },
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const config = await load()
        const ruleset = Permission.fromConfig(config.permission ?? {})

        // Last matching rule wins - "*" deny is last, so all agents are denied
        expect(Permission.evaluate("actor", "general", ruleset).action).toBe("deny")
        expect(Permission.evaluate("actor", "code-reviewer", ruleset).action).toBe("deny")
        expect(Permission.evaluate("actor", "unknown", ruleset).action).toBe("deny")

        // Since "*": "deny" is the last rule, disabled() finds it with findLast
        // and sees pattern: "*" with action: "deny", so actor is disabled
        const disabled = Permission.disabled(["actor"], ruleset)
        expect(disabled.has("actor")).toBe(true)
      },
    })
  })

  test("actor tool NOT disabled when specific allow comes last in config", async () => {
    await using tmp = await tmpdir({
      git: true,
      config: {
        permission: {
          actor: {
            "*": "deny",
            general: "allow",
          },
        },
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const config = await load()
        const ruleset = Permission.fromConfig(config.permission ?? {})

        // Evaluate uses findLast - "general" allow comes after "*" deny
        expect(Permission.evaluate("actor", "general", ruleset).action).toBe("allow")
        // Other agents still denied by the earlier "*" deny
        expect(Permission.evaluate("actor", "code-reviewer", ruleset).action).toBe("deny")

        // disabled() uses findLast and checks if the last rule has pattern: "*" with action: "deny"
        // In this case, the last rule is {pattern: "general", action: "allow"}, not pattern: "*"
        // So the actor tool is NOT disabled (even though most subagents are denied)
        const disabled = Permission.disabled(["actor"], ruleset)
        expect(disabled.has("actor")).toBe(false)
      },
    })
  })
})
