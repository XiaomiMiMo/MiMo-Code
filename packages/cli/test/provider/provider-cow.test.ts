import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { tmpdir } from "../fixture/fixture"
import { Instance } from "../../src/project/instance"
import { AppRuntime } from "../../src/effect/app-runtime"
import { ModelsDev, Provider } from "../../src/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { refreshProviders } from "../../src/provider/refresh"

afterEach(async () => {
  await Instance.disposeAll()
})

const listProviders = () =>
  AppRuntime.runPromise(
    Effect.gen(function* () {
      const svc = yield* Provider.Service
      return yield* svc.list()
    }),
  )

test("multiple directories share untouched frozen model objects via COW without cross-directory leakage", async () => {
  await using dirA = await tmpdir({
    config: {
      provider: {
        anthropic: {
          options: { apiKey: "key-a" },
          blacklist: ["claude-3-haiku-20240307"],
          models: {
            "claude-sonnet-4-20250514": {
              name: "Custom Sonnet A",
              variants: {
                customA: { thinking: { type: "enabled", budgetTokens: 2048 } },
              },
            },
          },
        },
        opencode: {
          options: { apiKey: "opencode-key-a" },
        },
      },
    },
  })

  await using dirB = await tmpdir({
    config: {
      provider: {
        anthropic: {
          options: { apiKey: "key-b" },
        },
      },
    },
  })

  const providersA = await Instance.provide({ directory: dirA.path, fn: listProviders })
  const providersB = await Instance.provide({ directory: dirB.path, fn: listProviders })

  const anthA = providersA[ProviderID.anthropic]
  const anthB = providersB[ProviderID.anthropic]
  expect(anthA).toBeDefined()
  expect(anthB).toBeDefined()

  // Untouched catalog models share identical object references across directories.
  const sharedModelID = Object.keys(anthA.models).find(
    (id) => id !== "claude-sonnet-4-20250514" && id in anthB.models,
  )
  expect(sharedModelID).toBeDefined()
  expect(anthA.models[sharedModelID!]).toBe(anthB.models[sharedModelID!])
  expect(Object.isFrozen(anthA.models[sharedModelID!])).toBe(true)

  // Directory A's config override and custom variants must not leak into Directory B.
  const customA = anthA.models["claude-sonnet-4-20250514"]
  const untouchedB = anthB.models["claude-sonnet-4-20250514"]
  expect(customA).toBeDefined()
  expect(untouchedB).toBeDefined()
  expect(customA).not.toBe(untouchedB)
  expect(customA.name).toBe("Custom Sonnet A")
  expect(customA.variants?.customA).toBeDefined()
  expect(untouchedB.name).not.toBe("Custom Sonnet A")
  expect(untouchedB.variants?.customA).toBeUndefined()

  // Directory A's blacklist must not hide models in Directory B.
  expect(anthA.models["claude-3-haiku-20240307"]).toBeUndefined()
  const anthropicModels = (await ModelsDev.getReadonly()).catalog.anthropic?.models
  if (anthropicModels && "claude-3-haiku-20240307" in anthropicModels) {
    expect(anthB.models["claude-3-haiku-20240307"]).toBeDefined()
  }

  // opencode custom loader filtering in Directory A (authenticated) vs Directory B (unauthenticated) must not cross-contaminate.
  const opencodeID = ProviderID.make("opencode")
  expect(providersB[opencodeID]).toBeUndefined()
  if (providersA[opencodeID]) {
    for (const model of Object.values(providersA[opencodeID].models)) {
      expect(model.cost.input).toBeGreaterThan(0)
    }
  }
})

test("catalog reset and refresh rebuilds the shared base cleanly", async () => {
  await using dir = await tmpdir({
    config: {
      provider: {
        anthropic: {
          options: { apiKey: "key-refresh" },
        },
      },
    },
  })

  const before = await Instance.provide({ directory: dir.path, fn: listProviders })
  const anthBefore = before[ProviderID.anthropic]
  const sampleID = Object.keys(anthBefore.models)[0]! as ModelID
  const modelBefore = anthBefore.models[sampleID]

  ModelsDev.Data.reset()
  expect(await refreshProviders()).toEqual({ state: "applied" })

  const after = await Instance.provide({ directory: dir.path, fn: listProviders })
  const modelAfter = after[ProviderID.anthropic].models[sampleID]
  expect(modelAfter).toBeDefined()
  expect(modelAfter).not.toBe(modelBefore)
  expect(Object.isFrozen(modelAfter)).toBe(true)
})

test("custom loader receives a mutable clone and never mutates the shared frozen base catalog", async () => {
  const { catalog } = await ModelsDev.getReadonly()
  const rawAnthropic = catalog.anthropic
  expect(rawAnthropic).toBeDefined()
  const deepFreeze = <T>(value: T): T => {
    if (!value || typeof value !== "object" || Object.isFrozen(value)) return value
    Object.freeze(value)
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item)
    return value
  }
  const frozenBase = deepFreeze(Provider.fromModelsDevProvider(rawAnthropic))
  expect(Object.isFrozen(frozenBase)).toBe(true)

  const modelIDs = Object.keys(frozenBase.models)
  expect(modelIDs.length).toBeGreaterThanOrEqual(2)
  const targetID = modelIDs[0]!
  const removedID = modelIDs[1]!
  const originalCost = frozenBase.models[targetID]!.cost.input
  expect(Object.isFrozen(frozenBase.models[targetID])).toBe(true)
  expect(Object.isFrozen(frozenBase.models[targetID]!.cost)).toBe(true)

  // Non-mutating custom loader keeps the shared frozen reference for COW efficiency.
  const untouched = await Effect.runPromise(
    Provider.invokeCustomLoader(
      () => Effect.succeed({ autoload: false, options: { headers: { "x-test": "1" } } }),
      frozenBase,
    ),
  )
  expect(untouched.mutated).toBe(false)
  expect(untouched.data).toBe(frozenBase)

  // Mutating custom loader succeeds in strict mode without TypeError and never mutates the shared frozen catalog.
  const mutated = await Effect.runPromise(
    Provider.invokeCustomLoader(
      (input) =>
        Effect.sync(() => {
          input.models[targetID]!.cost.input = originalCost + 42
          delete input.models[removedID]
          input.options.customFlag = true
          return { autoload: true, options: {} }
        }),
      frozenBase,
    ),
  )
  expect(mutated.mutated).toBe(true)
  expect(mutated.data).not.toBe(frozenBase)
  expect(mutated.data.models[targetID]!.cost.input).toBe(originalCost + 42)
  expect(mutated.data.models[removedID]).toBeUndefined()
  expect(mutated.data.options.customFlag).toBe(true)

  // Shared frozen base catalog remains completely untouched.
  expect(frozenBase.models[targetID]!.cost.input).toBe(originalCost)
  expect(frozenBase.models[removedID]).toBeDefined()
  expect(frozenBase.options.customFlag).toBeUndefined()
  expect(Object.isFrozen(frozenBase.models[targetID])).toBe(true)
})

test("unconditionally cloning provider before plugin hook.provider.models isolates shallow-merged frozen models", async () => {
  const { catalog } = await ModelsDev.getReadonly()
  const raw = catalog.anthropic
  expect(raw).toBeDefined()
  const frozenBase = Provider.fromModelsDevProvider(raw!)
  // Simulate mergeProvider: unfrozen top-level object holding deep-frozen nested models from baseDatabase.
  const shallowMerged = { ...frozenBase, options: { ...frozenBase.options, apiKey: "test" } }
  Object.freeze(frozenBase.models)
  const modelID = Object.keys(frozenBase.models)[0]!
  Object.freeze(frozenBase.models[modelID])
  Object.freeze(frozenBase.models[modelID]!.cost)
  const originalCost = frozenBase.models[modelID]!.cost.input
  expect(Object.isFrozen(shallowMerged)).toBe(false)
  expect(Object.isFrozen(shallowMerged.models[modelID]!.cost)).toBe(true)

  const hookInput = structuredClone(shallowMerged)
  hookInput.models[modelID]!.cost.input = originalCost + 99
  expect(hookInput.models[modelID]!.cost.input).toBe(originalCost + 99)
  expect(frozenBase.models[modelID]!.cost.input).toBe(originalCost)
})
