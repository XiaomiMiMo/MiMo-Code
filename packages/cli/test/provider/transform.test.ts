import type { ModelMessage } from "ai"
import { Flag } from "../../src/flag/flag"
import { ProviderTest } from "../fake/provider"
import { describe, expect, test } from "bun:test"
import { PNG } from "pngjs"
import { ProviderTransform, type Provider } from "../../src/provider"
import { DEFAULT_MAX_IMAGE_DIMENSION, imageDimensions } from "../../src/provider/image"
import { ModelID, ProviderID } from "../../src/provider/schema"

describe("ProviderTransform.options - setCacheKey", () => {
  const sessionID = "test-session-123"

  const mockModel = {
    id: "anthropic/claude-3-5-sonnet",
    providerID: "anthropic",
    api: {
      id: "claude-3-5-sonnet-20241022",
      url: "https://api.anthropic.com",
      npm: "@ai-sdk/anthropic",
    },
    name: "Claude 3.5 Sonnet",
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: true },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: {
      input: 0.003,
      output: 0.015,
      cache: { read: 0.0003, write: 0.00375 },
    },
    limit: {
      context: 200000,
      output: 8192,
    },
    status: "active",
    options: {},
    headers: {},
  } as any

  test("should set promptCacheKey when providerOptions.setCacheKey is true", () => {
    const result = ProviderTransform.options({
      model: mockModel,
      sessionID,
      providerOptions: { setCacheKey: true },
    })
    expect(result.promptCacheKey).toBe(sessionID)
  })

  test("should not set promptCacheKey when providerOptions.setCacheKey is false", () => {
    const result = ProviderTransform.options({
      model: mockModel,
      sessionID,
      providerOptions: { setCacheKey: false },
    })
    expect(result.promptCacheKey).toBeUndefined()
  })

  test("should not set promptCacheKey when providerOptions is undefined", () => {
    const result = ProviderTransform.options({
      model: mockModel,
      sessionID,
      providerOptions: undefined,
    })
    expect(result.promptCacheKey).toBeUndefined()
  })

  test("should not set promptCacheKey when providerOptions does not have setCacheKey", () => {
    const result = ProviderTransform.options({ model: mockModel, sessionID, providerOptions: {} })
    expect(result.promptCacheKey).toBeUndefined()
  })

  test("should set promptCacheKey for openai provider regardless of setCacheKey", () => {
    const openaiModel = {
      ...mockModel,
      providerID: "openai",
      api: {
        id: "gpt-4",
        url: "https://api.openai.com",
        npm: "@ai-sdk/openai",
      },
    }
    const result = ProviderTransform.options({ model: openaiModel, sessionID, providerOptions: {} })
    expect(result.promptCacheKey).toBe(sessionID)
  })

  test("should set store=false for openai provider", () => {
    const openaiModel = {
      ...mockModel,
      providerID: "openai",
      api: {
        id: "gpt-4",
        url: "https://api.openai.com",
        npm: "@ai-sdk/openai",
      },
    }
    const result = ProviderTransform.options({
      model: openaiModel,
      sessionID,
      providerOptions: {},
    })
    expect(result.store).toBe(false)
  })

  test("should set store=true for azure provider by default", () => {
    const azureModel = {
      ...mockModel,
      providerID: "azure",
      api: {
        id: "gpt-4",
        url: "https://azure.com",
        npm: "@ai-sdk/azure",
      },
    }
    const result = ProviderTransform.options({
      model: azureModel,
      sessionID,
      providerOptions: {},
    })
    expect(result.store).toBe(true)
  })
})

describe("ProviderTransform.maxOutputTokens", () => {
  const baseModel: Provider.Model = {
    id: ModelID.make("model"),
    providerID: ProviderID.make("test"),
    api: {
      id: "model",
      url: "https://example.com",
      npm: "@ai-sdk/openai-compatible",
    },
    name: "Test Model",
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: false,
      toolcall: true,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 1_000_000, output: 8_192 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2026-01-01",
  }

  test("uses the declared output limit for every model", () => {
    for (const id of ["claude-sonnet-4-6", "gpt-5.6", "mimo-v2.5", "test-model"]) {
      expect(ProviderTransform.maxOutputTokens({ ...baseModel, id: ModelID.make(id), api: { ...baseModel.api, id } })).toBe(8_192)
    }
    expect(ProviderTransform.maxOutputTokens({ ...baseModel, limit: { context: 1_000_000, output: 200_000 } })).toBe(
      200_000,
    )
  })

  test("falls back to 128K when no output limit is declared", () => {
    expect(ProviderTransform.maxOutputTokens({ ...baseModel, limit: { context: 1_000_000, output: 0 } })).toBe(128_000)
  })
})

describe("ProviderTransform.options - zai/zhipuai thinking", () => {
  const sessionID = "test-session-123"

  const createModel = (providerID: string) =>
    ({
      id: `${providerID}/glm-4.6`,
      providerID,
      api: {
        id: "glm-4.6",
        url: "https://open.bigmodel.cn/api/paas/v4",
        npm: "@ai-sdk/openai-compatible",
      },
      name: "GLM 4.6",
      capabilities: {
        temperature: true,
        reasoning: true,
        attachment: true,
        toolcall: true,
        input: { text: true, audio: false, image: true, video: false, pdf: true },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: {
        input: 0.001,
        output: 0.002,
        cache: { read: 0.0001, write: 0.0002 },
      },
      limit: {
        context: 128000,
        output: 8192,
      },
      status: "active",
      options: {},
      headers: {},
    }) as any

  for (const providerID of ["zai-coding-plan", "zai", "zhipuai-coding-plan", "zhipuai"]) {
    test(`${providerID} should set thinking cfg`, () => {
      const result = ProviderTransform.options({
        model: createModel(providerID),
        sessionID,
        providerOptions: {},
      })

      expect(result.thinking).toEqual({
        type: "enabled",
        clear_thinking: false,
      })
    })
  }
})

describe("ProviderTransform.options - google thinkingConfig gating", () => {
  const sessionID = "test-session-123"

  const createGoogleModel = (reasoning: boolean, npm: "@ai-sdk/google" | "@ai-sdk/google-vertex") =>
    ({
      id: `${npm === "@ai-sdk/google" ? "google" : "google-vertex"}/gemini-2.0-flash`,
      providerID: npm === "@ai-sdk/google" ? "google" : "google-vertex",
      api: {
        id: "gemini-2.0-flash",
        url: npm === "@ai-sdk/google" ? "https://generativelanguage.googleapis.com" : "https://vertexai.googleapis.com",
        npm,
      },
      name: "Gemini 2.0 Flash",
      capabilities: {
        temperature: true,
        reasoning,
        attachment: true,
        toolcall: true,
        input: { text: true, audio: false, image: true, video: false, pdf: true },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: {
        input: 0.001,
        output: 0.002,
        cache: { read: 0.0001, write: 0.0002 },
      },
      limit: {
        context: 1_000_000,
        output: 8192,
      },
      status: "active",
      options: {},
      headers: {},
    }) as any

  test("does not set thinkingConfig for google models without reasoning capability", () => {
    const result = ProviderTransform.options({
      model: createGoogleModel(false, "@ai-sdk/google"),
      sessionID,
      providerOptions: {},
    })
    expect(result.thinkingConfig).toBeUndefined()
  })

  test("sets thinkingConfig for google models with reasoning capability", () => {
    const result = ProviderTransform.options({
      model: createGoogleModel(true, "@ai-sdk/google"),
      sessionID,
      providerOptions: {},
    })
    expect(result.thinkingConfig).toEqual({
      includeThoughts: true,
    })
  })

  test("does not set thinkingConfig for vertex models without reasoning capability", () => {
    const result = ProviderTransform.options({
      model: createGoogleModel(false, "@ai-sdk/google-vertex"),
      sessionID,
      providerOptions: {},
    })
    expect(result.thinkingConfig).toBeUndefined()
  })
})

describe("ProviderTransform.options - textVerbosity", () => {
  const sessionID = "test-session-123"

  const createGpt5Model = (apiId: string) =>
    ({
      id: `openai/${apiId}`,
      providerID: "openai",
      api: {
        id: apiId,
        url: "https://api.openai.com",
        npm: "@ai-sdk/openai",
      },
      name: apiId,
      capabilities: {
        temperature: true,
        reasoning: true,
        attachment: true,
        toolcall: true,
        input: { text: true, audio: false, image: true, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0.03, output: 0.06, cache: { read: 0.001, write: 0.002 } },
      limit: { context: 128000, output: 4096 },
      status: "active",
      options: {},
      headers: {},
    }) as any

  test("never sets a default textVerbosity", () => {
    for (const id of ["gpt-5.2", "gpt-5.1", "gpt-5.2-chat-latest", "gpt-5-chat", "gpt-5.2-codex"]) {
      const result = ProviderTransform.options({ model: createGpt5Model(id), sessionID, providerOptions: {} })
      expect(result.textVerbosity).toBeUndefined()
    }
  })
})

describe("ProviderTransform.smallOptions", () => {
  const createModel = (apiId: string, npm: string, providerID: string, efforts?: string[]) =>
    ({
      id: `${providerID}/${apiId}`,
      providerID,
      api: { id: apiId, url: "https://example.com", npm },
      name: apiId,
      capabilities: { reasoning: true, ...(efforts ? { efforts } : {}) },
      limit: { context: 200_000, output: 64_000 },
    }) as any

  test("uses the lowest declared non-off effort with the Responses reasoning transport", () => {
    const result = ProviderTransform.smallOptions(
      createModel("test-model", "@ai-sdk/openai", "openai", ["none", "medium", "low", "high"]),
    ) as any
    expect(result.store).toBe(false)
    expect(result.reasoningEffort).toBe("low")
    expect(result.include).toEqual(["reasoning.encrypted_content"])
  })

  test("prefers minimal when declared and maps it to the SDK shape", () => {
    const result = ProviderTransform.smallOptions(
      createModel("test-model", "@ai-sdk/openai-compatible", "test", ["minimal", "low"]),
    ) as any
    expect(result).toEqual({ reasoningEffort: "minimal" })
  })

  test("leaves effort at the vendor default when no levels are declared", () => {
    for (const [id, npm, provider] of [
      ["gpt-5", "@ai-sdk/openai", "openai"],
      ["gemini-3-pro", "@ai-sdk/google", "google"],
      ["google/gemini-3-pro", "@openrouter/ai-sdk-provider", "openrouter"],
      ["test-model", "venice-ai-sdk-provider", "venice"],
    ]) {
      const result = ProviderTransform.smallOptions(createModel(id, npm, provider)) as any
      expect(result.reasoningEffort).toBeUndefined()
      expect(result.thinkingConfig).toBeUndefined()
      expect(result.reasoning).toBeUndefined()
      expect(result.veniceParameters).toBeUndefined()
    }
  })

  test("github-copilot keeps store:false and does not request encrypted reasoning", () => {
    const result = ProviderTransform.smallOptions(
      createModel("gpt-5", "@ai-sdk/github-copilot", "github-copilot"),
    ) as any
    expect(result.store).toBe(false)
    expect(result.include).toBeUndefined()
  })
})

describe("ProviderTransform.options - reasoning defaults", () => {
  const createModel = (apiId: string, npm: string, providerID: string) =>
    ({
      id: `${providerID}/${apiId}`,
      providerID,
      api: { id: apiId, url: "https://example.com", npm },
      name: apiId,
      capabilities: { reasoning: true },
      limit: { context: 200_000, output: 64_000 },
    }) as any

  test("sends reasoning transport but leaves the effort to the vendor default", () => {
    const openai = ProviderTransform.options({
      model: createModel("gpt-5.5", "@ai-sdk/openai", "openai"),
      sessionID: "test-session",
    })
    expect(openai.reasoningEffort).toBeUndefined()
    expect(openai.reasoningSummary).toBe("auto")
    expect(openai.include).toEqual(["reasoning.encrypted_content"])

    const google = ProviderTransform.options({
      model: createModel("gemini-3-pro", "@ai-sdk/google", "google"),
      sessionID: "test-session",
    })
    expect(google.thinkingConfig).toEqual({ includeThoughts: true })

    const openrouter = ProviderTransform.options({
      model: createModel("google/gemini-3-pro", "@openrouter/ai-sdk-provider", "openrouter"),
      sessionID: "test-session",
    })
    expect(openrouter.reasoning).toBeUndefined()
  })
})

describe("ProviderTransform.options - gateway", () => {
  const sessionID = "test-session-123"

  const createModel = (id: string) =>
    ({
      id,
      providerID: "vercel",
      api: {
        id,
        url: "https://ai-gateway.vercel.sh/v3/ai",
        npm: "@ai-sdk/gateway",
      },
      name: id,
      capabilities: {
        temperature: true,
        reasoning: true,
        attachment: true,
        toolcall: true,
        input: { text: true, audio: false, image: true, video: false, pdf: true },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: {
        input: 0.001,
        output: 0.002,
        cache: { read: 0.0001, write: 0.0002 },
      },
      limit: {
        context: 200_000,
        output: 8192,
      },
      status: "active",
      options: {},
      headers: {},
      release_date: "2024-01-01",
    }) as any

  test("puts gateway defaults under gateway key", () => {
    const model = createModel("anthropic/claude-sonnet-4")
    const result = ProviderTransform.options({ model, sessionID, providerOptions: {} })
    expect(result).toEqual({
      gateway: {
        caching: "auto",
      },
    })
  })
})

describe("ProviderTransform.providerOptions", () => {
  const createModel = (overrides: Partial<any> = {}) =>
    ({
      id: "test/test-model",
      providerID: "test",
      api: {
        id: "test-model",
        url: "https://api.test.com",
        npm: "@ai-sdk/openai",
      },
      name: "Test Model",
      capabilities: {
        temperature: true,
        reasoning: true,
        attachment: true,
        toolcall: true,
        input: { text: true, audio: false, image: true, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: {
        input: 0.001,
        output: 0.002,
        cache: { read: 0.0001, write: 0.0002 },
      },
      limit: {
        context: 200_000,
        output: 64_000,
      },
      status: "active",
      options: {},
      headers: {},
      release_date: "2024-01-01",
      ...overrides,
    }) as any

  test("uses sdk key for non-gateway models", () => {
    const model = createModel({
      providerID: "my-bedrock",
      api: {
        id: "anthropic.claude-sonnet-4",
        url: "https://bedrock.aws",
        npm: "@ai-sdk/amazon-bedrock",
      },
    })

    expect(ProviderTransform.providerOptions(model, { cachePoint: { type: "default" } })).toEqual({
      bedrock: { cachePoint: { type: "default" } },
    })
  })

  test("uses gateway model provider slug for gateway models", () => {
    const model = createModel({
      providerID: "vercel",
      api: {
        id: "anthropic/claude-sonnet-4",
        url: "https://ai-gateway.vercel.sh/v3/ai",
        npm: "@ai-sdk/gateway",
      },
    })

    expect(ProviderTransform.providerOptions(model, { thinking: { type: "enabled", budgetTokens: 12_000 } })).toEqual({
      anthropic: { thinking: { type: "enabled", budgetTokens: 12_000 } },
    })
  })

  test("falls back to gateway key when gateway api id is unscoped", () => {
    const model = createModel({
      id: "anthropic/claude-sonnet-4",
      providerID: "vercel",
      api: {
        id: "claude-sonnet-4",
        url: "https://ai-gateway.vercel.sh/v3/ai",
        npm: "@ai-sdk/gateway",
      },
    })

    expect(ProviderTransform.providerOptions(model, { thinking: { type: "enabled", budgetTokens: 12_000 } })).toEqual({
      gateway: { thinking: { type: "enabled", budgetTokens: 12_000 } },
    })
  })

  test("splits gateway routing options from provider-specific options", () => {
    const model = createModel({
      providerID: "vercel",
      api: {
        id: "anthropic/claude-sonnet-4",
        url: "https://ai-gateway.vercel.sh/v3/ai",
        npm: "@ai-sdk/gateway",
      },
    })

    expect(
      ProviderTransform.providerOptions(model, {
        gateway: { order: ["vertex", "anthropic"] },
        thinking: { type: "enabled", budgetTokens: 12_000 },
      }),
    ).toEqual({
      gateway: { order: ["vertex", "anthropic"] },
      anthropic: { thinking: { type: "enabled", budgetTokens: 12_000 } },
    } as any)
  })

  test("falls back to gateway key when model id has no provider slug", () => {
    const model = createModel({
      id: "claude-sonnet-4",
      providerID: "vercel",
      api: {
        id: "claude-sonnet-4",
        url: "https://ai-gateway.vercel.sh/v3/ai",
        npm: "@ai-sdk/gateway",
      },
    })

    expect(ProviderTransform.providerOptions(model, { reasoningEffort: "high" })).toEqual({
      gateway: { reasoningEffort: "high" },
    })
  })

  test("maps amazon slug to bedrock for provider options", () => {
    const model = createModel({
      providerID: "vercel",
      api: {
        id: "amazon/nova-2-lite",
        url: "https://ai-gateway.vercel.sh/v3/ai",
        npm: "@ai-sdk/gateway",
      },
    })

    expect(ProviderTransform.providerOptions(model, { reasoningConfig: { type: "enabled" } })).toEqual({
      bedrock: { reasoningConfig: { type: "enabled" } },
    })
  })

  test("uses groq slug for groq models", () => {
    const model = createModel({
      providerID: "vercel",
      api: {
        id: "groq/llama-3.3-70b-versatile",
        url: "https://ai-gateway.vercel.sh/v3/ai",
        npm: "@ai-sdk/gateway",
      },
    })

    expect(ProviderTransform.providerOptions(model, { reasoningFormat: "parsed" })).toEqual({
      groq: { reasoningFormat: "parsed" },
    })
  })
})

describe("ProviderTransform.schema - gemini array items", () => {
  test("adds missing items for array properties", () => {
    const geminiModel = {
      providerID: "google",
      api: {
        id: "gemini-3-pro",
      },
    } as any

    const schema = {
      type: "object",
      properties: {
        nodes: { type: "array" },
        edges: { type: "array", items: { type: "string" } },
      },
    } as any

    const result = ProviderTransform.schema(geminiModel, schema) as any

    expect(result.properties.nodes.items).toBeDefined()
    expect(result.properties.edges.items.type).toBe("string")
  })
})

describe("ProviderTransform.schema - gemini nested array items", () => {
  const geminiModel = {
    providerID: "google",
    api: {
      id: "gemini-3-pro",
    },
  } as any

  test("adds type to 2D array with empty inner items", () => {
    const schema = {
      type: "object",
      properties: {
        values: {
          type: "array",
          items: {
            type: "array",
            items: {}, // Empty items object
          },
        },
      },
    } as any

    const result = ProviderTransform.schema(geminiModel, schema) as any

    // Inner items should have a default type
    expect(result.properties.values.items.items.type).toBe("string")
  })

  test("adds items and type to 2D array with missing inner items", () => {
    const schema = {
      type: "object",
      properties: {
        data: {
          type: "array",
          items: { type: "array" }, // No items at all
        },
      },
    } as any

    const result = ProviderTransform.schema(geminiModel, schema) as any

    expect(result.properties.data.items.items).toBeDefined()
    expect(result.properties.data.items.items.type).toBe("string")
  })

  test("handles deeply nested arrays (3D)", () => {
    const schema = {
      type: "object",
      properties: {
        matrix: {
          type: "array",
          items: {
            type: "array",
            items: {
              type: "array",
              // No items
            },
          },
        },
      },
    } as any

    const result = ProviderTransform.schema(geminiModel, schema) as any

    expect(result.properties.matrix.items.items.items).toBeDefined()
    expect(result.properties.matrix.items.items.items.type).toBe("string")
  })

  test("preserves existing item types in nested arrays", () => {
    const schema = {
      type: "object",
      properties: {
        numbers: {
          type: "array",
          items: {
            type: "array",
            items: { type: "number" }, // Has explicit type
          },
        },
      },
    } as any

    const result = ProviderTransform.schema(geminiModel, schema) as any

    // Should preserve the explicit type
    expect(result.properties.numbers.items.items.type).toBe("number")
  })

  test("handles mixed nested structures with objects and arrays", () => {
    const schema = {
      type: "object",
      properties: {
        spreadsheetData: {
          type: "object",
          properties: {
            rows: {
              type: "array",
              items: {
                type: "array",
                items: {}, // Empty items
              },
            },
          },
        },
      },
    } as any

    const result = ProviderTransform.schema(geminiModel, schema) as any

    expect(result.properties.spreadsheetData.properties.rows.items.items.type).toBe("string")
  })
})

describe("ProviderTransform.schema - gemini combiner nodes", () => {
  const geminiModel = {
    providerID: "google",
    api: {
      id: "gemini-3-pro",
    },
  } as any

  const walk = (node: any, cb: (node: any, path: (string | number)[]) => void, path: (string | number)[] = []) => {
    if (node === null || typeof node !== "object") {
      return
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, cb, [...path, i]))
      return
    }
    cb(node, path)
    Object.entries(node).forEach(([key, value]) => walk(value, cb, [...path, key]))
  }

  test("keeps edits.items.anyOf without adding type", () => {
    const schema = {
      type: "object",
      properties: {
        edits: {
          type: "array",
          items: {
            anyOf: [
              {
                type: "object",
                properties: {
                  old_string: { type: "string" },
                  new_string: { type: "string" },
                },
                required: ["old_string", "new_string"],
              },
              {
                type: "object",
                properties: {
                  old_string: { type: "string" },
                  new_string: { type: "string" },
                  replace_all: { type: "boolean" },
                },
                required: ["old_string", "new_string"],
              },
            ],
          },
        },
      },
      required: ["edits"],
    } as any

    const result = ProviderTransform.schema(geminiModel, schema) as any

    expect(Array.isArray(result.properties.edits.items.anyOf)).toBe(true)
    expect(result.properties.edits.items.type).toBeUndefined()
  })

  test("does not add sibling keys to combiner nodes during sanitize", () => {
    const schema = {
      type: "object",
      properties: {
        edits: {
          type: "array",
          items: {
            anyOf: [{ type: "string" }, { type: "number" }],
          },
        },
        value: {
          oneOf: [{ type: "string" }, { type: "boolean" }],
        },
        meta: {
          allOf: [
            {
              type: "object",
              properties: { a: { type: "string" } },
            },
            {
              type: "object",
              properties: { b: { type: "string" } },
            },
          ],
        },
      },
    } as any
    const input = JSON.parse(JSON.stringify(schema))
    const result = ProviderTransform.schema(geminiModel, schema) as any

    walk(result, (node, path) => {
      const hasCombiner = Array.isArray(node.anyOf) || Array.isArray(node.oneOf) || Array.isArray(node.allOf)
      if (!hasCombiner) {
        return
      }
      const before = path.reduce((acc: any, key) => acc?.[key], input)
      const added = Object.keys(node).filter((key) => !(key in before))
      expect(added).toEqual([])
    })
  })
})

describe("ProviderTransform.schema - gemini non-object properties removal", () => {
  const geminiModel = {
    providerID: "google",
    api: {
      id: "gemini-3-pro",
    },
  } as any

  test("removes properties from non-object types", () => {
    const schema = {
      type: "object",
      properties: {
        data: {
          type: "string",
          properties: { invalid: { type: "string" } },
        },
      },
    } as any

    const result = ProviderTransform.schema(geminiModel, schema) as any

    expect(result.properties.data.type).toBe("string")
    expect(result.properties.data.properties).toBeUndefined()
  })

  test("removes required from non-object types", () => {
    const schema = {
      type: "object",
      properties: {
        data: {
          type: "array",
          items: { type: "string" },
          required: ["invalid"],
        },
      },
    } as any

    const result = ProviderTransform.schema(geminiModel, schema) as any

    expect(result.properties.data.type).toBe("array")
    expect(result.properties.data.required).toBeUndefined()
  })

  test("removes properties and required from nested non-object types", () => {
    const schema = {
      type: "object",
      properties: {
        outer: {
          type: "object",
          properties: {
            inner: {
              type: "number",
              properties: { bad: { type: "string" } },
              required: ["bad"],
            },
          },
        },
      },
    } as any

    const result = ProviderTransform.schema(geminiModel, schema) as any

    expect(result.properties.outer.properties.inner.type).toBe("number")
    expect(result.properties.outer.properties.inner.properties).toBeUndefined()
    expect(result.properties.outer.properties.inner.required).toBeUndefined()
  })

  test("keeps properties and required on object types", () => {
    const schema = {
      type: "object",
      properties: {
        data: {
          type: "object",
          properties: { name: { type: "string" } },
          required: ["name"],
        },
      },
    } as any

    const result = ProviderTransform.schema(geminiModel, schema) as any

    expect(result.properties.data.type).toBe("object")
    expect(result.properties.data.properties).toBeDefined()
    expect(result.properties.data.required).toEqual(["name"])
  })

  test("does not affect non-gemini providers", () => {
    const openaiModel = {
      providerID: "openai",
      api: {
        id: "gpt-4",
      },
    } as any

    const schema = {
      type: "object",
      properties: {
        data: {
          type: "string",
          properties: { invalid: { type: "string" } },
        },
      },
    } as any

    const result = ProviderTransform.schema(openaiModel, schema) as any

    expect(result.properties.data.properties).toBeDefined()
  })
})

describe("ProviderTransform.message - DeepSeek reasoning content", () => {
  test("DeepSeek with tool calls includes reasoning_content in providerOptions", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Let me think about this..." },
          {
            type: "tool-call",
            toolCallId: "test",
            toolName: "bash",
            input: { command: "echo hello" },
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(
      msgs,
      {
        id: ModelID.make("deepseek/deepseek-chat"),
        providerID: ProviderID.make("deepseek"),
        api: {
          id: "deepseek-chat",
          url: "https://api.deepseek.com",
          npm: "@ai-sdk/openai-compatible",
        },
        name: "DeepSeek Chat",
        capabilities: {
          temperature: true,
          reasoning: true,
          attachment: false,
          toolcall: true,
          input: { text: true, audio: false, image: false, video: false, pdf: false },
          output: { text: true, audio: false, image: false, video: false, pdf: false },
          interleaved: {
            field: "reasoning_content",
          },
        },
        cost: {
          input: 0.001,
          output: 0.002,
          cache: { read: 0.0001, write: 0.0002 },
        },
        limit: {
          context: 128000,
          output: 8192,
        },
        status: "active",
        options: {},
        headers: {},
        release_date: "2023-04-01",
      },
      {},
    )

    expect(result).toHaveLength(2)
    expect(result[0].content).toEqual([
      {
        type: "tool-call",
        toolCallId: "test",
        toolName: "bash",
        input: { command: "echo hello" },
      },
    ])
    expect(result[0].providerOptions?.openaiCompatible?.reasoning_content).toBe("Let me think about this...")
  })

  test("Non-DeepSeek providers leave reasoning content unchanged", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Should not be processed" },
          { type: "text", text: "Answer" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(
      msgs,
      {
        id: ModelID.make("openai/gpt-4"),
        providerID: ProviderID.make("openai"),
        api: {
          id: "gpt-4",
          url: "https://api.openai.com",
          npm: "@ai-sdk/openai",
        },
        name: "GPT-4",
        capabilities: {
          temperature: true,
          reasoning: false,
          attachment: true,
          toolcall: true,
          input: { text: true, audio: false, image: true, video: false, pdf: false },
          output: { text: true, audio: false, image: false, video: false, pdf: false },
          interleaved: false,
        },
        cost: {
          input: 0.03,
          output: 0.06,
          cache: { read: 0.001, write: 0.002 },
        },
        limit: {
          context: 128000,
          output: 4096,
        },
        status: "active",
        options: {},
        headers: {},
        release_date: "2023-04-01",
      },
      {},
    )

    expect(result[0].content).toEqual([
      { type: "reasoning", text: "Should not be processed" },
      { type: "text", text: "Answer" },
    ])
    expect(result[0].providerOptions?.openaiCompatible?.reasoning_content).toBeUndefined()
  })
})

describe("ProviderTransform.message - forced Anthropic reasoning content", () => {
  const flag = "MIMOCODE_FORCE_ANTHROPIC_REASONING_CONTENT"
  const model = {
    id: ModelID.make("anthropic/claude-sonnet-4"),
    providerID: ProviderID.make("anthropic"),
    api: {
      id: "claude-sonnet-4",
      url: "https://api.anthropic.com",
      npm: "@ai-sdk/anthropic",
    },
    name: "Claude Sonnet 4",
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: true },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: true,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 200_000, output: 8_192 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2025-05-22",
  } as Provider.Model

  test("is disabled by default", () => {
    const previous = process.env[flag]
    delete process.env[flag]
    try {
      const result = ProviderTransform.message(
        [
          {
            role: "assistant",
            content: [{ type: "reasoning", text: "unsigned thinking" }],
          },
          { role: "user", content: "next" },
        ],
        model,
        {},
      )

      expect(result[0].content).toEqual([{ type: "reasoning", text: "unsigned thinking" }])
    } finally {
      if (previous === undefined) delete process.env[flag]
      else process.env[flag] = previous
    }
  })

  test("replays unsigned Anthropic reasoning through the signed thinking path when enabled", () => {
    const previous = process.env[flag]
    process.env[flag] = "true"
    try {
      const result = ProviderTransform.message(
        [
          {
            role: "assistant",
            content: [
              {
                type: "reasoning",
                text: "unsigned thinking",
              },
              { type: "text", text: "final answer" },
            ],
          },
          { role: "user", content: "next" },
        ],
        model,
        {},
      )

      expect(result[0].content).toEqual([
        {
          type: "reasoning",
          text: "unsigned thinking",
          providerOptions: { anthropic: { signature: "" } },
        },
        { type: "text", text: "final answer" },
      ])
    } finally {
      if (previous === undefined) delete process.env[flag]
      else process.env[flag] = previous
    }
  })

  test("preserves signed Anthropic reasoning when enabled", () => {
    const previous = process.env[flag]
    process.env[flag] = "true"
    try {
      const reasoning = {
        type: "reasoning" as const,
        text: "signed thinking",
        providerOptions: { anthropic: { signature: "signature" } },
      }
      const result = ProviderTransform.message(
        [
          { role: "assistant", content: [reasoning] },
          { role: "user", content: "next" },
        ],
        model,
        {},
      )

      expect(result[0].content).toEqual([reasoning])
    } finally {
      if (previous === undefined) delete process.env[flag]
      else process.env[flag] = previous
    }
  })

  test("does not affect non-Anthropic reasoning when enabled", () => {
    const previous = process.env[flag]
    process.env[flag] = "true"
    try {
      const reasoning = {
        type: "reasoning" as const,
        text: "OpenAI reasoning",
      }
      const result = ProviderTransform.message(
        [
          { role: "assistant", content: [reasoning] },
          { role: "user", content: "next" },
        ],
        {
          ...model,
          id: ModelID.make("openai/gpt-5"),
          providerID: ProviderID.make("openai"),
          api: { id: "gpt-5", url: "https://api.openai.com", npm: "@ai-sdk/openai" },
        },
        {},
      )

      expect(result[0].content).toEqual([reasoning])
    } finally {
      if (previous === undefined) delete process.env[flag]
      else process.env[flag] = previous
    }
  })

})

describe("ProviderTransform.message - empty image handling", () => {
  const mockModel = {
    id: "anthropic/claude-3-5-sonnet",
    providerID: "anthropic",
    api: {
      id: "claude-3-5-sonnet-20241022",
      url: "https://api.anthropic.com",
      npm: "@ai-sdk/anthropic",
    },
    name: "Claude 3.5 Sonnet",
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: true },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: {
      input: 0.003,
      output: 0.015,
      cache: { read: 0.0003, write: 0.00375 },
    },
    limit: {
      context: 200000,
      output: 8192,
    },
    status: "active",
    options: {},
    headers: {},
  } as any

  test("should replace empty base64 image with error text", () => {
    const msgs = [
      {
        role: "user",
        content: [
          { type: "text", text: "What is in this image?" },
          { type: "image", image: "data:image/png;base64," },
        ],
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, mockModel, {})

    expect(result).toHaveLength(1)
    expect(result[0].content).toHaveLength(2)
    expect(result[0].content[0]).toEqual({ type: "text", text: "What is in this image?" })
    expect(result[0].content[1]).toEqual({
      type: "text",
      text: "ERROR: Image file is empty or corrupted. Please provide a valid image.",
    })
  })

  test("should keep valid base64 images unchanged", () => {
    const validBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
    const msgs = [
      {
        role: "user",
        content: [
          { type: "text", text: "What is in this image?" },
          { type: "image", image: `data:image/png;base64,${validBase64}` },
        ],
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, mockModel, {})

    expect(result).toHaveLength(1)
    expect(result[0].content).toHaveLength(2)
    expect(result[0].content[0]).toEqual({ type: "text", text: "What is in this image?" })
    expect(result[0].content[1]).toEqual({ type: "image", image: `data:image/png;base64,${validBase64}` })
  })

  test("should handle mixed valid and empty images", () => {
    const validBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
    const msgs = [
      {
        role: "user",
        content: [
          { type: "text", text: "Compare these images" },
          { type: "image", image: `data:image/png;base64,${validBase64}` },
          { type: "image", image: "data:image/jpeg;base64," },
        ],
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, mockModel, {})

    expect(result).toHaveLength(1)
    expect(result[0].content).toHaveLength(3)
    expect(result[0].content[0]).toEqual({ type: "text", text: "Compare these images" })
    expect(result[0].content[1]).toEqual({ type: "image", image: `data:image/png;base64,${validBase64}` })
    expect(result[0].content[2]).toEqual({
      type: "text",
      text: "ERROR: Image file is empty or corrupted. Please provide a valid image.",
    })
  })
})

describe("ProviderTransform.message - oversized image handling", () => {
  const PROVIDER_HARD_LIMIT = 5_242_880
  const mockModel = {
    id: "anthropic/claude-3-5-sonnet",
    providerID: "anthropic",
    api: { id: "claude-3-5-sonnet-20241022", url: "https://api.anthropic.com", npm: "@ai-sdk/anthropic" },
    name: "Claude 3.5 Sonnet",
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: true },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0.003, output: 0.015, cache: { read: 0.0003, write: 0.00375 } },
    limit: { context: 200000, output: 8192 },
    status: "active",
    options: {},
    headers: {},
  } as any

  const base64ByteSize = (b64: string) => {
    const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0
    return Math.floor((b64.length * 3) / 4) - padding
  }

  // A big decodable JPEG (>5 MB): noisy pixels resist JPEG compression, so the
  // encoded payload actually exceeds the limit and forces the shrink path.
  const bigJpegBase64 = (() => {
    const jpeg = require("jpeg-js")
    const width = 2600
    const height = 2600
    const data = Buffer.alloc(width * height * 4)
    for (let i = 0; i < data.length; i += 4) {
      data[i] = (i * 73) % 256
      data[i + 1] = (i * 151) % 256
      data[i + 2] = (i * 199) % 256
      data[i + 3] = 255
    }
    const encoded = jpeg.encode({ data, width, height }, 100)
    return Buffer.from(encoded.data).toString("base64")
  })()

  test("baseline: fixture is a real oversized image", () => {
    expect(base64ByteSize(bigJpegBase64)).toBeGreaterThan(PROVIDER_HARD_LIMIT)
  })

  test("recompresses an oversized user image below the limit", () => {
    const msgs = [
      {
        role: "user",
        content: [
          { type: "text", text: "What is in this image?" },
          { type: "image", image: `data:image/jpeg;base64,${bigJpegBase64}` },
        ],
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, mockModel, {})
    const part = (result[0].content as any[])[1]
    // Either shrunk to a smaller image, or stripped to text — never still oversized.
    if (part.type === "image") {
      const match = String(part.image).match(/^data:[^;]+;base64,(.*)$/)
      expect(match).not.toBeNull()
      expect(base64ByteSize(match![1])).toBeLessThanOrEqual(PROVIDER_HARD_LIMIT)
    } else {
      expect(part.type).toBe("text")
      expect(part.text).toContain("Image omitted")
    }
  })

  test("recompresses an oversized tool-result image below the limit", () => {
    const msgs = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_1",
            toolName: "read",
            output: {
              type: "content",
              value: [
                { type: "text", text: "Image read successfully" },
                { type: "media", mediaType: "image/jpeg", data: bigJpegBase64 },
              ],
            },
          },
        ],
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, mockModel, {})
    const entry = (result[0].content[0] as any).output.value[1]
    if (entry.type === "media" || entry.type === "image-data") {
      expect(base64ByteSize(entry.data)).toBeLessThanOrEqual(PROVIDER_HARD_LIMIT)
    } else {
      expect(entry.type).toBe("text")
      expect(entry.text).toContain("Image omitted")
    }
  })

  test("strips an oversized undecodable image (webp) to a placeholder", () => {
    // >5 MB of base64 that is NOT a decodable jpeg/png → must become a placeholder.
    const junk = Buffer.alloc(6_000_000, 0x42).toString("base64")
    const msgs = [
      {
        role: "user",
        content: [{ type: "image", image: `data:image/webp;base64,${junk}` }],
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, mockModel, {})
    const part = (result[0].content as any[])[0]
    expect(part.type).toBe("text")
    expect(part.text).toContain("was not sent to the model")
  })

  test("strips an oversized undecodable tool-result image to a placeholder", () => {
    const junk = Buffer.alloc(6_000_000, 0x42).toString("base64")
    const msgs = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_1",
            toolName: "read",
            output: {
              type: "content",
              value: [{ type: "media", mediaType: "image/webp", data: junk }],
            },
          },
        ],
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, mockModel, {})
    const entry = (result[0].content[0] as any).output.value[0]
    expect(entry.type).toBe("text")
    expect(entry.text).toContain("was not sent to the model")
  })

  test("leaves a small image untouched (default cap applies by default)", () => {
    const validBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
    const msgs = [
      { role: "user", content: [{ type: "image", image: `data:image/png;base64,${validBase64}` }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, mockModel, {})
    expect(result[0].content[0]).toEqual({ type: "image", image: `data:image/png;base64,${validBase64}` })
  })
})

describe("ProviderTransform.message - provider-aware image size cap", () => {
  const PROVIDER_HARD_LIMIT = 5_242_880

  const withApi = (providerID: string, api: { id: string; url: string; npm: string }, id?: string) =>
    ({
      id: id ?? `${providerID}/${api.id}`,
      providerID,
      api,
      name: api.id,
      capabilities: {
        temperature: true,
        reasoning: false,
        attachment: true,
        toolcall: true,
        input: { text: true, audio: false, image: true, video: false, pdf: true },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0.003, output: 0.015, cache: { read: 0.0003, write: 0.00375 } },
      limit: { context: 200000, output: 8192 },
      status: "active",
      options: {},
      headers: {},
    }) as any

  const base64ByteSize = (b64: string) => {
    const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0
    return Math.floor((b64.length * 3) / 4) - padding
  }

  // 6 MB of raw base64 bytes. Not a decodable jpeg/png, so if it ever hit the
  // cap path it would be STRIPPED to a placeholder — which makes "left untouched"
  // an unambiguous signal that no cap was applied. Prefixed with a valid WebP
  // header so sniff/verify treat it as image/webp rather than corrupt junk.
  const sixMbJunk = (() => {
    const bytes = Buffer.alloc(6_000_000, 0x42)
    bytes.write("RIFF", 0, "ascii")
    bytes.writeUInt32LE(5_999_992, 4)
    bytes.write("WEBP", 8, "ascii")
    bytes.write("VP8X", 12, "ascii")
    bytes.writeUIntLE(99, 24, 3)
    bytes.writeUIntLE(99, 27, 3)
    return bytes.toString("base64")
  })()
  const wrappedSixMbJunk = sixMbJunk.replace(/.{76}/g, "$&\n")
  const widePng = (() => {
    const png = new PNG({ width: 2_100, height: 10 })
    png.data.fill(0x80)
    return PNG.sync.write(png).toString("base64")
  })()
  const wideWebp = (() => {
    const bytes = Buffer.alloc(30)
    bytes.write("RIFF", 0, "ascii")
    bytes.writeUInt32LE(22, 4)
    bytes.write("WEBP", 8, "ascii")
    bytes.write("VP8X", 12, "ascii")
    bytes.writeUIntLE(2_099, 24, 3)
    bytes.writeUIntLE(9, 27, 3)
    return bytes.toString("base64")
  })()
  const wideGif = (() => {
    const bytes = Buffer.alloc(10)
    bytes.write("GIF89a", 0, "ascii")
    bytes.writeUInt16LE(2_100, 6)
    bytes.writeUInt16LE(10, 8)
    return bytes.toString("base64")
  })()

  test("baseline: fixture exceeds the anthropic 5MB hard limit", () => {
    expect(base64ByteSize(sixMbJunk)).toBeGreaterThan(PROVIDER_HARD_LIMIT)
  })

  test.each([
    ["native Anthropic", "anthropic", "claude-sonnet-4", "@ai-sdk/anthropic"],
    ["Vertex Anthropic", "google-vertex-anthropic", "claude-sonnet-4", "@ai-sdk/google-vertex/anthropic"],
    ["Bedrock", "amazon-bedrock", "anthropic.claude-sonnet-4", "@ai-sdk/amazon-bedrock"],
    ["Gateway Claude", "gateway", "anthropic/claude-sonnet-4", "@ai-sdk/gateway"],
    ["OpenRouter Claude", "openrouter", "anthropic/claude-sonnet-4", "@openrouter/ai-sdk-provider"],
    ["Copilot Claude", "github-copilot", "claude-sonnet-4", "@ai-sdk/github-copilot"],
  ])("%s scales a small-byte image whose edge exceeds 2000px", (_, providerID, apiID, npm) => {
    const model = withApi(providerID, { id: apiID, url: "https://example.invalid", npm })
    const result = ProviderTransform.message(
      [{ role: "user", content: [{ type: "image", image: `data:image/png;base64,${widePng}` }] }] as any[],
      model,
      {},
    )
    const part = (result[0].content as any[])[0]
    expect(part.type).toBe("image")
    const base64 = String(part.image).replace(/^data:[^;]+;base64,/, "")
    const dimensions = imageDimensions(part.mediaType, Buffer.from(base64, "base64"))
    expect(dimensions && Math.max(dimensions.width, dimensions.height)).toBe(DEFAULT_MAX_IMAGE_DIMENSION)
  })

  test("non-Claude gateway leaves the same over-2000px image untouched", () => {
    const image = `data:image/png;base64,${widePng}`
    const model = withApi("gateway", { id: "openai/gpt-5", url: "https://example.invalid", npm: "@ai-sdk/gateway" })
    const part = (
      ProviderTransform.message([{ role: "user", content: [{ type: "image", image }] }] as any[], model, {})[0]
        .content as any[]
    )[0]
    expect(part).toEqual({ type: "image", image })
  })

  test("malformed PNG becomes a placeholder instead of reaching Anthropic", () => {
    const model = withApi("anthropic", {
      id: "claude-sonnet-4",
      url: "https://api.anthropic.com",
      npm: "@ai-sdk/anthropic",
    })
    const image = Buffer.from("not really a png").toString("base64")
    const part = (
      ProviderTransform.message(
        [{ role: "user", content: [{ type: "image", image: `data:image/png;base64,${image}` }] }] as any[],
        model,
        {},
      )[0].content as any[]
    )[0]
    expect(part.type).toBe("text")
    expect(part.text).toContain("was not sent to the model")
  })

  test.each([
    ["WebP", "image/webp", wideWebp],
    ["GIF", "image/gif", wideGif],
  ])("small-byte over-2000px %s becomes a placeholder", (_, mime, data) => {
    const model = withApi("anthropic", {
      id: "claude-sonnet-4",
      url: "https://api.anthropic.com",
      npm: "@ai-sdk/anthropic",
    })
    const part = (ProviderTransform.message(
      [{ role: "user", content: [{ type: "image", image: `data:${mime};base64,${data}` }] }] as any[],
      model,
      {},
    )[0].content as any[])[0]
    expect(part.type).toBe("text")
    expect(part.text).toContain("Image omitted")
  })

  test("small-byte over-2000px WebP tool result becomes a placeholder", () => {
    const model = withApi("anthropic", {
      id: "claude-sonnet-4",
      url: "https://api.anthropic.com",
      npm: "@ai-sdk/anthropic",
    })
    const result = ProviderTransform.message(
      [
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call_1",
              toolName: "read",
              output: { type: "content", value: [{ type: "media", mediaType: "image/webp", data: wideWebp }] },
            },
          ],
        },
      ] as any[],
      model,
      {},
    )
    const entry = (result[0].content[0] as any).output.value[0]
    expect(entry.type).toBe("text")
    expect(entry.text).toContain("Image omitted")
  })

  const userMsgs = () =>
    [{ role: "user", content: [{ type: "image", image: `data:image/webp;base64,${sixMbJunk}` }] }] as any[]

  const toolMsgs = () =>
    [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_1",
            toolName: "read",
            output: { type: "content", value: [{ type: "media", mediaType: "image/webp", data: sixMbJunk }] },
          },
        ],
      },
    ] as any[]

  const fileMsgs = (data: string | Uint8Array | URL) =>
    [
      {
        role: "user",
        content: [{ type: "file", mediaType: "image/webp", filename: "capture.webp", data }],
      },
    ] as any[]

  test("anthropic: strips an oversized undecodable user image (cap enforced)", () => {
    const model = withApi("anthropic", {
      id: "claude-3-5-sonnet-20241022",
      url: "https://api.anthropic.com",
      npm: "@ai-sdk/anthropic",
    })
    const part = (ProviderTransform.message(userMsgs(), model, {})[0].content as any[])[0]
    expect(part.type).toBe("text")
    expect(part.text).toContain("Image omitted")
  })

  test("anthropic: caps normalized raw-base64 and byte-array image files", () => {
    const model = withApi("anthropic", {
      id: "claude-3-5-sonnet-20241022",
      url: "https://api.anthropic.com",
      npm: "@ai-sdk/anthropic",
    })

    for (const data of [sixMbJunk, wrappedSixMbJunk, Buffer.from(sixMbJunk, "base64")]) {
      const part = (ProviderTransform.message(fileMsgs(data), model, {})[0].content as any[])[0]
      expect(part.type).toBe("text")
      expect(part.text).toContain("Image omitted")
    }
  })

  test("anthropic: leaves remote image-file URLs untouched", () => {
    const model = withApi("anthropic", {
      id: "claude-3-5-sonnet-20241022",
      url: "https://api.anthropic.com",
      npm: "@ai-sdk/anthropic",
    })
    const remote = new URL("https://example.com/capture.webp")
    const part = (ProviderTransform.message(fileMsgs(remote), model, {})[0].content as any[])[0]
    expect(part).toEqual({ type: "file", mediaType: "image/webp", filename: "capture.webp", data: remote })
  })

  test("bedrock: strips an oversized undecodable tool-result image (cap enforced)", () => {
    const model = withApi("amazon-bedrock", {
      id: "anthropic.claude-opus-4-6",
      url: "https://bedrock-runtime.us-east-1.amazonaws.com",
      npm: "@ai-sdk/amazon-bedrock",
    })
    const entry = (ProviderTransform.message(toolMsgs(), model, {})[0].content[0] as any).output.value[0]
    expect(entry.type).toBe("text")
    expect(entry.text).toContain("Image omitted")
  })

  test("openai: leaves a 6MB user image UNTOUCHED (no cap for non-anthropic)", () => {
    const model = withApi("openai", { id: "gpt-4o", url: "https://api.openai.com", npm: "@ai-sdk/openai" })
    const part = (ProviderTransform.message(userMsgs(), model, {})[0].content as any[])[0]
    expect(part).toEqual({ type: "image", image: `data:image/webp;base64,${sixMbJunk}` })
  })

  test("openai: leaves a 6MB raw-base64 image file UNTOUCHED (no cap for non-anthropic)", () => {
    const model = withApi("openai", { id: "gpt-4o", url: "https://api.openai.com", npm: "@ai-sdk/openai" })
    const part = (ProviderTransform.message(fileMsgs(sixMbJunk), model, {})[0].content as any[])[0]
    expect(part).toEqual({
      type: "file",
      mediaType: "image/webp",
      filename: "capture.webp",
      data: sixMbJunk,
    })
  })

  test("openai: leaves a 6MB tool-result image UNTOUCHED (no cap for non-anthropic)", () => {
    const model = withApi("openai", { id: "gpt-4o", url: "https://api.openai.com", npm: "@ai-sdk/openai" })
    const entry = (ProviderTransform.message(toolMsgs(), model, {})[0].content[0] as any).output.value[0]
    expect(entry).toEqual({ type: "media", mediaType: "image/webp", data: sixMbJunk })
  })

  test("openrouter claude: still caps (routes to anthropic) — strips oversized image", () => {
    const model = withApi(
      "openrouter",
      { id: "anthropic/claude-sonnet-4", url: "https://openrouter.ai/api", npm: "@openrouter/ai-sdk-provider" },
      "openrouter/anthropic/claude-sonnet-4",
    )
    const part = (ProviderTransform.message(userMsgs(), model, {})[0].content as any[])[0]
    expect(part.type).toBe("text")
    expect(part.text).toContain("Image omitted")
  })

  test("openrouter non-claude: leaves a 6MB image UNTOUCHED (no anthropic route)", () => {
    const model = withApi(
      "openrouter",
      { id: "openai/gpt-4o", url: "https://openrouter.ai/api", npm: "@openrouter/ai-sdk-provider" },
      "openrouter/openai/gpt-4o",
    )
    const part = (ProviderTransform.message(userMsgs(), model, {})[0].content as any[])[0]
    expect(part).toEqual({ type: "image", image: `data:image/webp;base64,${sixMbJunk}` })
  })
})

describe("ProviderTransform.message - image sniff, transcode, and ImageInputError", () => {
  const jpeg = require("jpeg-js")
  const vision = {
    id: "gpt-4o",
    providerID: "openai",
    api: { id: "gpt-4o", url: "https://api.openai.com", npm: "@ai-sdk/openai" },
    name: "gpt-4o",
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 1, output: 1, cache: { read: 0, write: 0 } },
    limit: { context: 8000, output: 2000 },
    status: "active",
    options: {},
    headers: {},
  } as any

  function tinyJpeg() {
    const width = 2
    const height = 2
    const data = Buffer.alloc(width * height * 4, 80)
    for (let i = 3; i < data.length; i += 4) data[i] = 255
    return Buffer.from(jpeg.encode({ data, width, height }, 90).data)
  }

  function tinyBmp() {
    const width = 2
    const height = 1
    const rowSize = Math.floor((24 * width + 31) / 32) * 4
    const bytes = Buffer.alloc(54 + rowSize)
    bytes.write("BM", 0, "ascii")
    bytes.writeUInt32LE(bytes.length, 2)
    bytes.writeUInt32LE(54, 10)
    bytes.writeUInt32LE(40, 14)
    bytes.writeInt32LE(width, 18)
    bytes.writeInt32LE(height, 22)
    bytes.writeUInt16LE(1, 26)
    bytes.writeUInt16LE(24, 28)
    bytes.writeUInt32LE(rowSize, 34)
    bytes[54] = 0
    bytes[55] = 128
    bytes[56] = 255
    bytes[57] = 255
    bytes[58] = 128
    bytes[59] = 0
    return bytes
  }

  test("rewrites a JPEG labeled as PNG to the sniffed MIME", () => {
    const bytes = tinyJpeg()
    const part = (
      ProviderTransform.message(
        [
          {
            role: "user",
            content: [{ type: "image", image: `data:image/png;base64,${bytes.toString("base64")}` }],
          },
        ] as any[],
        vision,
        {},
      )[0].content as any[]
    )[0]
    expect(part.type).toBe("image")
    expect(part.mediaType).toBe("image/jpeg")
    expect(String(part.image).startsWith("data:image/jpeg;base64,")).toBe(true)
  })

  test("transcodes BMP to PNG before send", () => {
    const bytes = tinyBmp()
    const part = (
      ProviderTransform.message(
        [
          {
            role: "user",
            content: [{ type: "file", mediaType: "image/bmp", filename: "shot.bmp", data: bytes.toString("base64") }],
          },
        ] as any[],
        vision,
        {},
      )[0].content as any[]
    )[0]
    expect(part.type).toBe("file")
    expect(part.mediaType).toBe("image/png")
    const decoded = PNG.sync.read(Buffer.from(part.data, "base64"))
    expect(decoded.width).toBe(2)
    expect(decoded.height).toBe(1)
    expect(decoded.data[0]).toBe(255)
    expect(decoded.data[1]).toBe(128)
    expect(decoded.data[2]).toBe(0)
  })

  test("corrupt image becomes ImageInputError text and is not forwarded", () => {
    const part = (
      ProviderTransform.message(
        [{ role: "user", content: [{ type: "image", image: "data:image/png;base64,bm90YSBwbmc=" }] }] as any[],
        vision,
        {},
      )[0].content as any[]
    )[0]
    expect(part.type).toBe("text")
    expect(part.text).toContain("was not sent to the model")
    expect(part.text).not.toContain("bm90YSBwbmc=")
  })

  test("corrupt tool-result image is not forwarded to the provider", () => {
    const entry = (
      ProviderTransform.message(
        [
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "call_1",
                toolName: "read",
                output: { type: "content", value: [{ type: "media", mediaType: "image/png", data: "bm90YSBwbmc=" }] },
              },
            ],
          },
        ] as any[],
        vision,
        {},
      )[0].content[0] as any
    ).output.value[0]
    expect(entry.type).toBe("text")
    expect(entry.text).toContain("was not sent to the model")
  })

  test("verifiedBase64 PNG header pass-through preserves valid user and tool images while still catching corrupt or mismatched payloads", () => {
    const png = new PNG({ width: 4, height: 4 })
    png.data.fill(200)
    const pngBase64 = PNG.sync.write(png).toString("base64")
    const jpegBase64 = tinyJpeg().toString("base64")
    const verified = new Set([pngBase64, jpegBase64])

    const userPart = (
      ProviderTransform.message(
        [
          {
            role: "user",
            content: [{ type: "file", mediaType: "image/png", filename: "ok.png", data: pngBase64 }],
          },
        ] as any[],
        vision,
        {},
        verified,
      )[0].content as any[]
    )[0]
    expect(userPart).toEqual({ type: "file", mediaType: "image/png", filename: "ok.png", data: pngBase64 })

    const toolEntry = (
      ProviderTransform.message(
        [
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "call_ok",
                toolName: "read",
                output: { type: "content", value: [{ type: "media", mediaType: "image/png", data: pngBase64 }] },
              },
            ],
          },
        ] as any[],
        vision,
        {},
        verified,
      )[0].content[0] as any
    ).output.value[0]
    expect(toolEntry).toEqual({ type: "media", mediaType: "image/png", data: pngBase64 })

    // Claimed PNG but actually JPEG must still bypass header pass-through and rewrite MIME to image/jpeg.
    const mismatched = (
      ProviderTransform.message(
        [
          {
            role: "user",
            content: [{ type: "file", mediaType: "image/png", filename: "lie.png", data: jpegBase64 }],
          },
        ] as any[],
        vision,
        {},
        verified,
      )[0].content as any[]
    )[0]
    expect(mismatched.type).toBe("file")
    expect(mismatched.mediaType).toBe("image/jpeg")

    // Untrusted large base64 with a single mid-string invalid character must still be rejected by imagePayload.
    const corruptMid = `${"AAAA".repeat(1024)}!AAA${"AAAA".repeat(1023)}`
    const untrusted = (
      ProviderTransform.message(
        [
          {
            role: "user",
            content: [{ type: "file", mediaType: "image/png", filename: "bad.png", data: corruptMid }],
          },
        ] as any[],
        vision,
        {},
      )[0].content as any[]
    )[0]
    expect(untrusted).toEqual({ type: "file", mediaType: "image/png", filename: "bad.png", data: corruptMid })
  })

  test("header pass-through handles GIF/WebP and falls back for oversized, tiny (<30B), and missing-MIME images", () => {
    const gifValid = Buffer.concat([
      Buffer.from("GIF89a", "ascii"),
      Buffer.from([0x04, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00]),
      Buffer.alloc(24, 0x00),
    ])
    const gifBase64 = gifValid.toString("base64")

    const webpValid = Buffer.alloc(32)
    webpValid.write("RIFF", 0, "ascii")
    webpValid.writeUInt32LE(24, 4)
    webpValid.write("WEBP", 8, "ascii")
    webpValid.write("VP8X", 12, "ascii")
    webpValid.writeUInt32LE(10, 16)
    webpValid.writeUIntLE(15, 24, 3) // width = 16
    webpValid.writeUIntLE(15, 27, 3) // height = 16
    const webpBase64 = webpValid.toString("base64")

    const tinyGif = Buffer.concat([
      Buffer.from("GIF89a", "ascii"),
      Buffer.from([0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x3b]),
    ]) // 14 bytes (<30 bytes header threshold)
    const tinyGifBase64 = tinyGif.toString("base64")

    const png = new PNG({ width: 4, height: 4 })
    png.data.fill(180)
    const pngBase64 = PNG.sync.write(png).toString("base64")

    const widePng = new PNG({ width: 2200, height: 100 })
    widePng.data.fill(120)
    const widePngBase64 = PNG.sync.write(widePng).toString("base64")

    const verified = new Set([gifBase64, webpBase64, tinyGifBase64, pngBase64, widePngBase64])

    const passedGif = (
      ProviderTransform.message(
        [{ role: "user", content: [{ type: "file", mediaType: "image/gif", filename: "a.gif", data: gifBase64 }] }] as any[],
        vision,
        {},
        verified,
      )[0].content as any[]
    )[0]
    expect(passedGif).toEqual({ type: "file", mediaType: "image/gif", filename: "a.gif", data: gifBase64 })

    const passedWebp = (
      ProviderTransform.message(
        [{ role: "user", content: [{ type: "file", mediaType: "image/webp", filename: "a.webp", data: webpBase64 }] }] as any[],
        vision,
        {},
        verified,
      )[0].content as any[]
    )[0]
    expect(passedWebp).toEqual({ type: "file", mediaType: "image/webp", filename: "a.webp", data: webpBase64 })

    // Tiny (<30B) GIF safely bypasses header shortcut and still passes full prepareImage path.
    const passedTinyGif = (
      ProviderTransform.message(
        [{ role: "user", content: [{ type: "file", mediaType: "image/gif", filename: "tiny.gif", data: tinyGifBase64 }] }] as any[],
        vision,
        {},
        verified,
      )[0].content as any[]
    )[0]
    expect(passedTinyGif).toEqual({ type: "file", mediaType: "image/gif", filename: "tiny.gif", data: tinyGifBase64 })

    // Missing claimedMime bypasses header shortcut and rewrites to the sniffed image/png MIME.
    const missingMime = (
      ProviderTransform.message(
        [{ role: "user", content: [{ type: "image", image: pngBase64 }] }] as any[],
        vision,
        {},
        verified,
      )[0].content as any[]
    )[0]
    expect(missingMime.type).toBe("image")
    expect(missingMime.mediaType).toBe("image/png")

    // Oversized dimension (>2000px) on Anthropic must bypass header pass-through and recompress.
    const anthropicVision = {
      ...vision,
      providerID: "anthropic",
      id: "anthropic/claude-sonnet-4-5",
      api: { ...vision.api, npm: "@ai-sdk/anthropic", id: "claude-sonnet-4-5" },
    } as any
    const compressedWide = (
      ProviderTransform.message(
        [{ role: "user", content: [{ type: "file", mediaType: "image/png", filename: "wide.png", data: widePngBase64 }] }] as any[],
        anthropicVision,
        {},
        verified,
      )[0].content as any[]
    )[0]
    expect(compressedWide.type).toBe("file")
    expect(compressedWide.mediaType).toBe("image/jpeg")
    expect(compressedWide.data).not.toBe(widePngBase64)
  })
})

describe("ProviderTransform.message - anthropic empty content filtering", () => {
  const anthropicModel = {
    id: "anthropic/claude-3-5-sonnet",
    providerID: "anthropic",
    api: {
      id: "claude-3-5-sonnet-20241022",
      url: "https://api.anthropic.com",
      npm: "@ai-sdk/anthropic",
    },
    name: "Claude 3.5 Sonnet",
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: true },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: {
      input: 0.003,
      output: 0.015,
      cache: { read: 0.0003, write: 0.00375 },
    },
    limit: {
      context: 200000,
      output: 8192,
    },
    status: "active",
    options: {},
    headers: {},
  } as any

  test("filters out messages with empty string content", () => {
    const msgs = [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "" },
      { role: "user", content: "World" },
    ] as any[]

    const result = ProviderTransform.message(msgs, anthropicModel, {})

    expect(result).toHaveLength(2)
    // String content is left unchanged by the crash guard (strings are valid
    // ModelMessage content — the AI SDK handles them natively).
    expect(result[0].content).toBe("Hello")
    expect(result[1].content).toBe("World")
  })

  test("filters out empty text parts from array content", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "" },
          { type: "text", text: "Hello" },
          { type: "text", text: "" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, anthropicModel, {})

    expect(result).toHaveLength(2)
    expect(result[0].content).toHaveLength(1)
    expect(result[0].content[0]).toEqual({ type: "text", text: "Hello" })
  })

  test("filters out empty reasoning parts from array content", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "" },
          { type: "text", text: "Answer" },
          { type: "reasoning", text: "" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, anthropicModel, {})

    expect(result).toHaveLength(2)
    expect(result[0].content).toHaveLength(1)
    expect(result[0].content[0]).toEqual({ type: "text", text: "Answer" })
  })

  test("preserves empty Anthropic reasoning with a signature", () => {
    const reasoning = {
      type: "reasoning" as const,
      text: "",
      providerOptions: { anthropic: { signature: "signed-thinking" } },
    }
    const msgs = [
      {
        role: "assistant",
        content: [reasoning, { type: "text", text: "Answer" }],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, anthropicModel, {})

    expect(result).toHaveLength(2)
    expect(result[0].content).toEqual([reasoning, { type: "text", text: "Answer" }])
  })

  test("preserves signed empty reasoning from a custom Anthropic route", () => {
    const result = ProviderTransform.message(
      [
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "",
              providerOptions: { prod: { signature: "prod-signature" } },
            },
            { type: "text", text: "Answer" },
          ],
        },
        { role: "user", content: [{ type: "text", text: "next" }] },
      ] as any[],
      { ...anthropicModel, providerID: "prod" },
      {},
    )

    expect(result[0].content[0]).toEqual({
      type: "reasoning",
      text: "",
      providerOptions: { anthropic: { signature: "prod-signature" } },
    })
  })

  test("removes entire message when all parts are empty", () => {
    const msgs = [
      { role: "user", content: "Hello" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "" },
          { type: "reasoning", text: "" },
        ],
      },
      { role: "user", content: "World" },
    ] as any[]

    const result = ProviderTransform.message(msgs, anthropicModel, {})

    expect(result).toHaveLength(2)
    expect(result[0].content).toBe("Hello")
    expect(result[1].content).toBe("World")
  })

  test("keeps non-text/reasoning parts even if text parts are empty", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "" },
          { type: "tool-call", toolCallId: "123", toolName: "bash", input: { command: "ls" } },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, anthropicModel, {})

    expect(result).toHaveLength(2)
    expect(result[0].content).toHaveLength(1)
    expect(result[0].content[0]).toEqual({
      type: "tool-call",
      toolCallId: "123",
      toolName: "bash",
      input: { command: "ls" },
    })
  })

  test("keeps messages with valid text alongside empty parts", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Thinking..." },
          { type: "text", text: "" },
          { type: "text", text: "Result" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, anthropicModel, {})

    expect(result).toHaveLength(2)
    expect(result[0].content).toHaveLength(2)
    expect(result[0].content[0]).toEqual({ type: "reasoning", text: "Thinking..." })
    expect(result[0].content[1]).toEqual({ type: "text", text: "Result" })
  })

  test("filters empty content for bedrock provider", () => {
    const bedrockModel = {
      ...anthropicModel,
      id: "amazon-bedrock/anthropic.claude-opus-4-6",
      providerID: "amazon-bedrock",
      api: {
        id: "anthropic.claude-opus-4-6",
        url: "https://bedrock-runtime.us-east-1.amazonaws.com",
        npm: "@ai-sdk/amazon-bedrock",
      },
    }

    const msgs = [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "" },
          { type: "text", text: "Answer" },
        ],
      },
      // Bedrock rejects a trailing assistant message, so end on a user turn to
      // isolate the empty-content filtering behavior under test here.
      { role: "user", content: "Thanks" },
    ] as any[]

    const result = ProviderTransform.message(msgs, bedrockModel, {})

    expect(result).toHaveLength(3)
    expect(result[0].content).toBe("Hello")
    expect(result[1].content).toHaveLength(1)
    expect(result[1].content[0]).toEqual({ type: "text", text: "Answer" })
    expect(result[2].content).toBe("Thanks")
  })

  test("does not filter for non-anthropic providers", () => {
    const openaiModel = {
      ...anthropicModel,
      providerID: "openai",
      api: {
        id: "gpt-4",
        url: "https://api.openai.com",
        npm: "@ai-sdk/openai",
      },
    }

    const msgs = [
      { role: "assistant", content: "" },
      {
        role: "assistant",
        content: [{ type: "text", text: "" }],
      },
      { role: "user", content: "next" },
    ] as any[]

    const result = ProviderTransform.message(msgs, openaiModel, {})

    // The anthropic-only empty-PART stripping still does not run for other
    // providers (that is what this test guards), but the provider-agnostic
    // non-empty-content invariant DOES: npm-gating it is exactly what let an
    // empty-content message reach a Bedrock-backed gateway. Both empty assistant
    // messages here are residue with nothing to preserve, so they are dropped and
    // the request correctly ends with the real user turn.
    expect(result).toHaveLength(1)
    expect(result[0].role).toBe("user")
    expect(result[0].content).toBe("next")
  })

  test("splits anthropic assistant messages when text trails tool calls", () => {
    const msgs = [
      {
        role: "user",
        content: [{ type: "text", text: "Check my home directory for PDFs" }],
      },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "toolu_1", toolName: "read", input: { filePath: "/root" } },
          { type: "tool-call", toolCallId: "toolu_2", toolName: "glob", input: { pattern: "**/*.pdf" } },
          { type: "text", text: "I checked your home directory and looked for PDF files." },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "toolu_1", toolName: "read", output: { type: "text", value: "ok" } },
          {
            type: "tool-result",
            toolCallId: "toolu_2",
            toolName: "glob",
            output: { type: "text", value: "No files found" },
          },
        ],
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, anthropicModel, {}) as any[]

    expect(result).toHaveLength(4)
    expect(result[1]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "I checked your home directory and looked for PDF files." }],
    })
    expect(result[2]).toMatchObject({
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "toolu_1", toolName: "read", input: { filePath: "/root" } },
        { type: "tool-call", toolCallId: "toolu_2", toolName: "glob", input: { pattern: "**/*.pdf" } },
      ],
    })
  })

  test("leaves valid anthropic assistant tool ordering unchanged", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "I checked your home directory and looked for PDF files." },
          { type: "tool-call", toolCallId: "toolu_1", toolName: "read", input: { filePath: "/root" } },
          { type: "tool-call", toolCallId: "toolu_2", toolName: "glob", input: { pattern: "**/*.pdf" } },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, anthropicModel, {}) as any[]

    expect(result).toHaveLength(2)
    expect(result[0].content).toMatchObject([
      { type: "text", text: "I checked your home directory and looked for PDF files." },
      { type: "tool-call", toolCallId: "toolu_1", toolName: "read", input: { filePath: "/root" } },
      { type: "tool-call", toolCallId: "toolu_2", toolName: "glob", input: { pattern: "**/*.pdf" } },
    ])
  })

  test("splits vertex anthropic assistant messages when text trails tool calls", () => {
    const model = {
      ...anthropicModel,
      providerID: "google-vertex-anthropic",
      api: {
        id: "claude-sonnet-4@20250514",
        url: "https://us-central1-aiplatform.googleapis.com",
        npm: "@ai-sdk/google-vertex/anthropic",
      },
    }

    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "toolu_1", toolName: "read", input: { filePath: "/root" } },
          { type: "tool-call", toolCallId: "toolu_2", toolName: "glob", input: { pattern: "**/*.pdf" } },
          { type: "text", text: "I checked your home directory and looked for PDF files." },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {}) as any[]

    expect(result).toHaveLength(3)
    expect(result[0]).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "I checked your home directory and looked for PDF files." }],
    })
    expect(result[1]).toMatchObject({
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "toolu_1", toolName: "read", input: { filePath: "/root" } },
        { type: "tool-call", toolCallId: "toolu_2", toolName: "glob", input: { pattern: "**/*.pdf" } },
      ],
    })
  })
})

describe("ProviderTransform.isAssistantPrefillRejection - error-body detection (defensive backstop)", () => {
  // Backstop for any path that might still slip a trailing assistant prefill to
  // the wire despite the unconditional proactive drop. The only reliable signal
  // for the rejection is the deterministic 400 body, so detection keys off that.
  const bedrockPrefillBody = JSON.stringify({
    message: "This model does not support assistant message prefill. The conversation must end with a user message.",
    Service: "BedrockRuntime",
  })

  test("detects the AI SDK APICallError shape (statusCode 400 + responseBody)", () => {
    const error = {
      name: "AI_APICallError",
      statusCode: 400,
      responseBody: bedrockPrefillBody,
      message: "Bad Request",
      isRetryable: false,
    }
    expect(ProviderTransform.isAssistantPrefillRejection(error)).toBe(true)
  })

  test("detects the phrase in the error message even when responseBody is absent", () => {
    const error = {
      statusCode: 400,
      message: "This model does not support assistant message prefill.",
    }
    expect(ProviderTransform.isAssistantPrefillRejection(error)).toBe(true)
  })

  test("detects the 'must end with a user message' variant (case-insensitive)", () => {
    const error = { statusCode: 400, responseBody: "The conversation MUST END WITH A USER MESSAGE." }
    expect(ProviderTransform.isAssistantPrefillRejection(error)).toBe(true)
  })

  test("matches when statusCode is a numeric string (some gateways stringify it)", () => {
    const error = { statusCode: "400", responseBody: bedrockPrefillBody }
    expect(ProviderTransform.isAssistantPrefillRejection(error)).toBe(true)
  })

  test("does NOT match an unrelated 400 (no prefill phrase)", () => {
    const error = { statusCode: 400, responseBody: JSON.stringify({ message: "invalid_request: bad tool schema" }) }
    expect(ProviderTransform.isAssistantPrefillRejection(error)).toBe(false)
  })

  test("does NOT match a non-400 status even if the phrase appears (must be the 400 rejection)", () => {
    const error = { statusCode: 500, responseBody: "does not support assistant message prefill" }
    expect(ProviderTransform.isAssistantPrefillRejection(error)).toBe(false)
  })

  test("does NOT match null / undefined / non-object", () => {
    expect(ProviderTransform.isAssistantPrefillRejection(undefined)).toBe(false)
    expect(ProviderTransform.isAssistantPrefillRejection(null)).toBe(false)
    expect(ProviderTransform.isAssistantPrefillRejection("does not support assistant message prefill")).toBe(false)
  })

  test("matches when statusCode is absent but the phrase is present (stream-body error without a parsed status)", () => {
    const error = { message: "400 does not support assistant message prefill (Service: BedrockRuntime)" }
    expect(ProviderTransform.isAssistantPrefillRejection(error)).toBe(true)
  })
})

describe("ProviderTransform.ensureTrailingUserMessage - safe proactive guard (never deletes a completed reply)", () => {
  const withProvider = (providerID: string, api: { id: string; url: string; npm: string }) =>
    ({
      id: `${providerID}/${api.id}`,
      providerID,
      api,
      name: api.id,
      capabilities: {
        temperature: true,
        reasoning: false,
        attachment: true,
        toolcall: true,
        input: { text: true, audio: false, image: true, video: false, pdf: true },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0.003, output: 0.015, cache: { read: 0.0003, write: 0.00375 } },
      limit: { context: 200000, output: 8192 },
      status: "active",
      options: {},
      headers: {},
    }) as any

  const anthropicModel = withProvider("anthropic", {
    id: "claude-3-5-sonnet-20241022",
    url: "https://api.anthropic.com",
    npm: "@ai-sdk/anthropic",
  })
  const bedrockModel = withProvider("amazon-bedrock", {
    id: "anthropic.claude-opus-4-6",
    url: "https://bedrock-runtime.us-east-1.amazonaws.com",
    npm: "@ai-sdk/amazon-bedrock",
  })
  // Gateway exposing an Anthropic-backed model via a dotted id — the live-400 path
  // (gateway -> Bedrock). The guard is provider-agnostic so it applies here too.
  const gatewayModel = withProvider("mimo", {
    id: "anthropic.claude-sonnet-4",
    url: "http://gateway.example/v1/messages",
    npm: "@ai-sdk/anthropic",
  })

  test("preserves a COMPLETED trailing assistant reply and appends a continuation user turn (no content deleted)", () => {
    const msgs = [
      { role: "user", content: "q" },
      { role: "assistant", content: [{ type: "text", text: "the full completed answer" }] },
    ] as any[]
    const result = ProviderTransform.ensureTrailingUserMessage(msgs)
    expect(result).toHaveLength(3)
    // Reply preserved verbatim...
    expect(result[1].role).toBe("assistant")
    expect((result[1].content as any)[0].text).toBe("the full completed answer")
    // ...and the conversation now ends with a user message.
    expect(result[result.length - 1].role).toBe("user")
  })

  test("preserves a trailing assistant that carries a tool-call (real content) via a continuation user turn", () => {
    const msgs = [
      { role: "user", content: "read" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "read", input: {} }] },
    ] as any[]
    const result = ProviderTransform.ensureTrailingUserMessage(msgs)
    expect(result.some((m) => Array.isArray(m.content) && (m.content[0] as any)?.type === "tool-call")).toBe(true)
    expect(result[result.length - 1].role).toBe("user")
  })

  test("drops an INCOMPLETE (empty) trailing assistant (residue) without appending anything", () => {
    const msgs = [
      { role: "user", content: "q" },
      { role: "assistant", content: [] },
    ] as any[]
    const result = ProviderTransform.ensureTrailingUserMessage(msgs)
    expect(result).toHaveLength(1)
    expect(result[0].role).toBe("user")
  })

  test("drops a reasoning-only trailing assistant (residue: no final text/tool-call, matches toModelMessages)", () => {
    const msgs = [
      { role: "user", content: "q" },
      { role: "assistant", content: [{ type: "reasoning", text: "some reasoning" }] },
    ] as any[]
    const result = ProviderTransform.ensureTrailingUserMessage(msgs)
    // A reasoning-only trailing assistant carries no final answer or tool call, so
    // it is residue (upstream toModelMessages skips such aborted turns). Dropped;
    // the conversation then ends on the user turn with nothing appended.
    expect(result).toHaveLength(1)
    expect(result[0].role).toBe("user")
  })

  test("peels trailing empty residue but preserves an earlier content-bearing reply with a continuation turn", () => {
    const msgs = [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "text", text: "real reply" }] },
      { role: "assistant", content: [] },
      { role: "assistant", content: "   " },
    ] as any[]
    const result = ProviderTransform.ensureTrailingUserMessage(msgs)
    expect(result.some((m) => Array.isArray(m.content) && (m.content[0] as any)?.text === "real reply")).toBe(true)
    expect(result[result.length - 1].role).toBe("user")
  })

  test("leaves a conversation already ending with a user message untouched (identity)", () => {
    const msgs = [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "bye" },
    ] as any[]
    expect(ProviderTransform.ensureTrailingUserMessage(msgs)).toBe(msgs)
  })

  test("leaves a trailing tool message untouched (tool result is a valid conversation end, not a prefill)", () => {
    const msgs = [
      { role: "user", content: "read" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "read", input: {} }] },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "c1", toolName: "read", output: { type: "text", value: "ok" } }],
      },
    ] as any[]
    const result = ProviderTransform.ensureTrailingUserMessage(msgs)
    expect(result).toHaveLength(3)
    expect(result[result.length - 1].role).toBe("tool")
  })

  describe("end-to-end via message() — every provider ends the request with a user message", () => {
    for (const [label, model] of [
      ["anthropic-native", anthropicModel],
      ["bedrock", bedrockModel],
      ["anthropic gateway", gatewayModel],
    ] as const) {
      test(`${label}: a completed trailing reply is kept and the request ends with a user message`, () => {
        const msgs = [
          { role: "user", content: "Question?" },
          { role: "assistant", content: [{ type: "text", text: "Completed answer." }] },
        ] as any[]
        const result = ProviderTransform.message(msgs, model, {})
        expect(result[result.length - 1].role).toBe("user")
        expect(
          result.some((m: any) => Array.isArray(m.content) && m.content.some((p: any) => p.text === "Completed answer.")),
        ).toBe(true)
      })
    }
  })
})

describe("ProviderTransform.dropTrailingAssistantPrefill - hard prune (reactive backstop last resort)", () => {
  test("drops the entire trailing assistant run, discarding content", () => {
    const msgs = [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "text", text: "second" }] },
    ] as any[]
    const result = ProviderTransform.dropTrailingAssistantPrefill(msgs)
    expect(result).toHaveLength(1)
    expect(result[0].role).toBe("user")
  })

  test("only drops the trailing run, preserving mid-conversation assistants", () => {
    const msgs = [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "mid" }] },
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "text", text: "tail" }] },
    ] as any[]
    const result = ProviderTransform.dropTrailingAssistantPrefill(msgs)
    expect(result[result.length - 1].role).toBe("user")
    expect(result[result.length - 1].content).toBe("go")
    expect(result.some((m) => Array.isArray(m.content) && (m.content[0] as any)?.text === "mid")).toBe(true)
  })

  test("leaves a user/tool-terminated list unchanged (identity)", () => {
    const msgs = [{ role: "user", content: "hi" }] as any[]
    expect(ProviderTransform.dropTrailingAssistantPrefill(msgs)).toBe(msgs)
  })
})


describe("ProviderTransform.message - strip openai metadata when store=false", () => {
  const openaiModel = {
    id: "openai/gpt-5",
    providerID: "openai",
    api: {
      id: "gpt-5",
      url: "https://api.openai.com",
      npm: "@ai-sdk/openai",
    },
    name: "GPT-5",
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0.03, output: 0.06, cache: { read: 0.001, write: 0.002 } },
    limit: { context: 128000, output: 4096 },
    status: "active",
    options: {},
    headers: {},
  } as any

  test("strips non-reasoning openai itemId and keeps reasoning grouping key when store=false", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "thinking...",
            providerOptions: {
              openai: {
                itemId: "rs_123",
                reasoningEncryptedContent: "encrypted",
              },
            },
          },
          {
            type: "text",
            text: "Hello",
            providerOptions: {
              openai: {
                itemId: "msg_456",
              },
            },
          },
          {
            type: "tool-call",
            toolCallId: "call_1",
            toolName: "task",
            input: {},
            providerOptions: {
              openai: {
                itemId: "fc_789",
              },
            },
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, openaiModel, { store: false }) as any[]

    expect(result).toHaveLength(2)
    expect(result[0].content[0].providerOptions?.openai?.itemId).toBe("rs_123")
    expect(result[0].content[0].providerOptions?.openai?.reasoningEncryptedContent).toBe("encrypted")
    expect(result[0].content[1].providerOptions?.openai?.itemId).toBeUndefined()
    expect(result[0].content[2].providerOptions?.openai?.itemId).toBeUndefined()
  })

  test("strips non-reasoning itemId based on SDK package namespace, not provider ID", () => {
    // Custom providerID but @ai-sdk/openai npm (e.g. a proxy) remaps to the openai key,
    // keeps reasoning itemId for SDK grouping, and strips non-reasoning itemId.
    const zenModel = {
      ...openaiModel,
      providerID: "zen",
    }
    const msgs = [
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "thinking...",
            providerOptions: {
              zen: {
                itemId: "rs_123",
                reasoningEncryptedContent: "encrypted",
              },
            },
          },
          {
            type: "text",
            text: "Hello",
            providerOptions: {
              zen: {
                itemId: "msg_456",
              },
            },
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, zenModel, { store: false }) as any[]

    expect(result).toHaveLength(2)
    expect(result[0].content[0].providerOptions?.openai?.itemId).toBe("rs_123")
    expect(result[0].content[0].providerOptions?.openai?.reasoningEncryptedContent).toBe("encrypted")
    expect(result[0].content[1].providerOptions?.openai?.itemId).toBeUndefined()
  })

  test("strips itemId but preserves other openai options", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Hello",
            providerOptions: {
              openai: {
                itemId: "msg_123",
                otherOption: "value",
              },
            },
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, openaiModel, { store: false }) as any[]

    expect(result[0].content[0].providerOptions?.openai?.itemId).toBeUndefined()
    expect(result[0].content[0].providerOptions?.openai?.otherOption).toBe("value")
  })

  test("strips Azure itemId from the azure namespace when store=false", () => {
    const azureModel = {
      ...openaiModel,
      providerID: "azure",
      api: {
        id: "gpt-5",
        url: "https://example.openai.azure.com",
        npm: "@ai-sdk/azure",
      },
    }
    const msgs = [
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Hello",
            providerOptions: {
              azure: { itemId: "msg_123", otherOption: "value" },
            },
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, azureModel, { store: false }) as any[]

    expect(result[0].content[0].providerOptions?.azure?.itemId).toBeUndefined()
    expect(result[0].content[0].providerOptions?.azure?.otherOption).toBe("value")
  })

  test("preserves metadata for openai package when store is true", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Hello",
            providerOptions: {
              openai: {
                itemId: "msg_123",
              },
            },
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    // store=true keeps itemId (stateful Responses API resolves items by id)
    const result = ProviderTransform.message(msgs, openaiModel, { store: true }) as any[]

    expect(result[0].content[0].providerOptions?.openai?.itemId).toBe("msg_123")
  })

  test("preserves metadata for non-openai packages when store is false", () => {
    const anthropicModel = {
      ...openaiModel,
      providerID: "anthropic",
      api: {
        id: "claude-3",
        url: "https://api.anthropic.com",
        npm: "@ai-sdk/anthropic",
      },
    }
    const msgs = [
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Hello",
            providerOptions: {
              anthropic: {
                itemId: "msg_123",
              },
            },
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    // store=false does NOT strip for non-openai/azure packages
    const result = ProviderTransform.message(msgs, anthropicModel, { store: false }) as any[]

    expect(result[0].content[0].providerOptions?.anthropic?.itemId).toBe("msg_123")
  })

  test("preserves metadata using providerID key for openai-compatible packages", () => {
    const opencodeModel = {
      ...openaiModel,
      providerID: "opencode",
      api: {
        id: "opencode-test",
        url: "https://api.mimocode.ai",
        npm: "@ai-sdk/openai-compatible",
      },
    }
    const msgs = [
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Hello",
            providerOptions: {
              opencode: {
                itemId: "msg_123",
                otherOption: "value",
              },
            },
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, opencodeModel, { store: false }) as any[]

    // @ai-sdk/openai-compatible is not in the strip list, so itemId survives
    expect(result[0].content[0].providerOptions?.opencode?.itemId).toBe("msg_123")
    expect(result[0].content[0].providerOptions?.opencode?.otherOption).toBe("value")
  })

  test("does not strip metadata for non-openai packages when store is not false", () => {
    const anthropicModel = {
      ...openaiModel,
      providerID: "anthropic",
      api: {
        id: "claude-3",
        url: "https://api.anthropic.com",
        npm: "@ai-sdk/anthropic",
      },
    }
    const msgs = [
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Hello",
            providerOptions: {
              anthropic: {
                itemId: "msg_123",
              },
            },
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, anthropicModel, {}) as any[]

    expect(result[0].content[0].providerOptions?.anthropic?.itemId).toBe("msg_123")
  })
})

describe("ProviderTransform.message - providerOptions key remapping", () => {
  const createModel = (providerID: string, npm: string) =>
    ({
      id: `${providerID}/test-model`,
      providerID,
      api: {
        id: "test-model",
        url: "https://api.test.com",
        npm,
      },
      name: "Test Model",
      capabilities: {
        temperature: true,
        reasoning: false,
        attachment: true,
        toolcall: true,
        input: { text: true, audio: false, image: true, video: false, pdf: true },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0.001, output: 0.002, cache: { read: 0.0001, write: 0.0002 } },
      limit: { context: 128000, output: 8192 },
      status: "active",
      options: {},
      headers: {},
    }) as any

  test("azure keeps 'azure' key and does not remap to 'openai'", () => {
    const model = createModel("azure", "@ai-sdk/azure")
    const msgs = [
      {
        role: "user",
        content: "Hello",
        providerOptions: {
          azure: { someOption: "value" },
        },
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {})

    expect(result[0].providerOptions?.azure).toEqual({ someOption: "value" })
    expect(result[0].providerOptions?.openai).toBeUndefined()
  })

  test("azure cognitive services remaps providerID to 'azure' key", () => {
    const model = createModel("azure-cognitive-services", "@ai-sdk/azure")
    const msgs = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Hello",
            providerOptions: {
              "azure-cognitive-services": { part: true },
            },
          },
        ],
        providerOptions: {
          "azure-cognitive-services": { someOption: "value" },
        },
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {}) as any[]
    const part = result[0].content[0] as any

    expect(result[0].providerOptions?.azure).toEqual({ someOption: "value" })
    expect(result[0].providerOptions?.["azure-cognitive-services"]).toBeUndefined()
    expect(part.providerOptions?.azure).toEqual({ part: true })
    expect(part.providerOptions?.["azure-cognitive-services"]).toBeUndefined()
  })

  test("copilot remaps providerID to 'copilot' key", () => {
    const model = createModel("github-copilot", "@ai-sdk/github-copilot")
    const msgs = [
      {
        role: "user",
        content: "Hello",
        providerOptions: {
          copilot: { someOption: "value" },
        },
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {})

    expect(result[0].providerOptions?.copilot).toEqual({ someOption: "value" })
    expect(result[0].providerOptions?.["github-copilot"]).toBeUndefined()
  })

  test("bedrock remaps providerID to 'bedrock' key", () => {
    const model = createModel("my-bedrock", "@ai-sdk/amazon-bedrock")
    const msgs = [
      {
        role: "user",
        content: "Hello",
        providerOptions: {
          "my-bedrock": { someOption: "value" },
        },
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {})

    expect(result[0].providerOptions?.bedrock).toEqual({ someOption: "value" })
    expect(result[0].providerOptions?.["my-bedrock"]).toBeUndefined()
  })
})

describe("ProviderTransform.message - claude w/bedrock custom inference profile", () => {
  test("adds cachePoint", () => {
    const model = {
      id: "amazon-bedrock/custom-claude-sonnet-4.5",
      providerID: "amazon-bedrock",
      api: {
        id: "arn:aws:bedrock:xxx:yyy:application-inference-profile/zzz",
        url: "https://api.test.com",
        npm: "@ai-sdk/amazon-bedrock",
      },
      name: "Custom inference profile",
      capabilities: {},
      options: {},
      headers: {},
    } as any

    const msgs = [
      {
        role: "user",
        content: "Hello",
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {})

    expect(result[0].providerOptions?.bedrock).toEqual(
      expect.objectContaining({
        cachePoint: {
          type: "default",
        },
      }),
    )
  })
})

describe("ProviderTransform.message - bedrock caching with non-bedrock providerID", () => {
  test("applies cache options at message level when npm package is amazon-bedrock", () => {
    const model = {
      id: "aws/us.anthropic.claude-opus-4-6-v1",
      providerID: "aws",
      api: {
        id: "us.anthropic.claude-opus-4-6-v1",
        url: "https://bedrock-runtime.us-east-1.amazonaws.com",
        npm: "@ai-sdk/amazon-bedrock",
      },
      name: "Claude Opus 4.6",
      capabilities: {},
      options: {},
      headers: {},
    } as any

    const msgs = [
      {
        role: "system",
        content: [{ type: "text", text: "You are a helpful assistant" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "Hello" }],
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {}) as any[]

    // Cache should be at the message level and not the content-part level
    expect(result[0].providerOptions?.bedrock).toEqual({
      cachePoint: { type: "default" },
    })
    expect(result[0].content[0].providerOptions?.bedrock).toBeUndefined()
  })
})

describe("ProviderTransform.message - cache control on gateway", () => {
  const createModel = (overrides: Partial<any> = {}) =>
    ({
      id: "anthropic/claude-sonnet-4",
      providerID: "vercel",
      api: {
        id: "anthropic/claude-sonnet-4",
        url: "https://ai-gateway.vercel.sh/v3/ai",
        npm: "@ai-sdk/gateway",
      },
      name: "Claude Sonnet 4",
      capabilities: {
        temperature: true,
        reasoning: true,
        attachment: true,
        toolcall: true,
        input: { text: true, audio: false, image: true, video: false, pdf: true },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0.001, output: 0.002, cache: { read: 0.0001, write: 0.0002 } },
      limit: { context: 200_000, output: 8192 },
      status: "active",
      options: {},
      headers: {},
      ...overrides,
    }) as any

  test("gateway does not set cache control for anthropic models", () => {
    const model = createModel()
    const msgs = [
      {
        role: "system",
        content: [{ type: "text", text: "You are a helpful assistant" }],
      },
      {
        role: "user",
        content: "Hello",
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {}) as any[]

    expect(result[0].content[0].providerOptions).toBeUndefined()
    expect(result[0].providerOptions).toBeUndefined()
  })

  test("non-gateway anthropic keeps existing cache control behavior", () => {
    const model = createModel({
      providerID: "anthropic",
      api: {
        id: "claude-sonnet-4",
        url: "https://api.anthropic.com",
        npm: "@ai-sdk/anthropic",
      },
    })
    const msgs = [
      {
        role: "system",
        content: "You are a helpful assistant",
      },
      {
        role: "user",
        content: "Hello",
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {}) as any[]

    expect(result[0].providerOptions).toEqual({
      anthropic: {
        cacheControl: {
          type: "ephemeral",
        },
      },
      openrouter: {
        cacheControl: {
          type: "ephemeral",
        },
      },
      bedrock: {
        cachePoint: {
          type: "default",
        },
      },
      openaiCompatible: {
        cache_control: {
          type: "ephemeral",
        },
      },
      copilot: {
        copilot_cache_control: {
          type: "ephemeral",
        },
      },
      alibaba: {
        cacheControl: {
          type: "ephemeral",
        },
      },
    })
  })

  test("non-gateway anthropic with cachePromptTTL '1h' sets ttl on anthropic and openrouter only", () => {
    const model = createModel({
      providerID: "anthropic",
      api: {
        id: "claude-sonnet-4",
        url: "https://api.anthropic.com",
        npm: "@ai-sdk/anthropic",
      },
      cachePromptTTL: "1h",
    })
    const msgs = [
      {
        role: "system",
        content: "You are a helpful assistant",
      },
      {
        role: "user",
        content: "Hello",
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {}) as any[]

    expect(result[0].providerOptions).toEqual({
      anthropic: {
        cacheControl: { type: "ephemeral", ttl: "1h" },
      },
      openrouter: {
        cacheControl: { type: "ephemeral", ttl: "1h" },
      },
      bedrock: {
        cachePoint: { type: "default" },
      },
      openaiCompatible: {
        cache_control: { type: "ephemeral" },
      },
      copilot: {
        copilot_cache_control: { type: "ephemeral" },
      },
      alibaba: {
        cacheControl: { type: "ephemeral" },
      },
    })
  })

  test("non-gateway anthropic with cachePromptTTL '5m' does not set ttl (default behavior)", () => {
    const model = createModel({
      providerID: "anthropic",
      api: {
        id: "claude-sonnet-4",
        url: "https://api.anthropic.com",
        npm: "@ai-sdk/anthropic",
      },
      cachePromptTTL: "5m",
    })
    const msgs = [
      { role: "system", content: "You are a helpful assistant" },
      { role: "user", content: "Hello" },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {}) as any[]

    expect(result[0].providerOptions?.anthropic).toEqual({ cacheControl: { type: "ephemeral" } })
    expect(result[0].providerOptions?.openrouter).toEqual({ cacheControl: { type: "ephemeral" } })
  })

  test("google-vertex-anthropic applies cache control", () => {
    const model = createModel({
      providerID: "google-vertex-anthropic",
      api: {
        id: "google-vertex-anthropic",
        url: "https://us-central1-aiplatform.googleapis.com",
        npm: "@ai-sdk/google-vertex/anthropic",
      },
      id: "claude-sonnet-4@20250514",
    })
    const msgs = [
      {
        role: "system",
        content: "You are a helpful assistant",
      },
      {
        role: "user",
        content: "Hello",
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {}) as any[]

    // String content is left as-is (not normalized to array), so cache markers
    // are applied at the message level — the pre-existing behavior.
    expect(result[0].providerOptions).toEqual({
      anthropic: {
        cacheControl: {
          type: "ephemeral",
        },
      },
      openrouter: {
        cacheControl: {
          type: "ephemeral",
        },
      },
      bedrock: {
        cachePoint: {
          type: "default",
        },
      },
      openaiCompatible: {
        cache_control: {
          type: "ephemeral",
        },
      },
      copilot: {
        copilot_cache_control: {
          type: "ephemeral",
        },
      },
      alibaba: {
        cacheControl: {
          type: "ephemeral",
        },
      },
    })
  })

  test("openai-compatible with claude in model id does NOT trigger caching", () => {
    const model = createModel({
      id: "gateway/claude-opus-4-8",
      providerID: "custom",
      api: {
        id: "gateway/claude-opus-4-8",
        url: "https://proxy.example.com/v1",
        npm: "@ai-sdk/openai-compatible",
      },
    })
    const msgs = [
      {
        role: "system",
        content: "You are a helpful assistant",
      },
      {
        role: "user",
        content: "Hello",
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {}) as any[]

    expect(result[0].providerOptions).toBeUndefined()
  })

  test("multi-turn anthropic pins breakpoints to last system + last two messages", () => {
    const model = createModel({
      providerID: "anthropic",
      api: { id: "claude-sonnet-4", url: "https://api.anthropic.com", npm: "@ai-sdk/anthropic" },
    })
    const msgs = [
      { role: "system", content: "You are a helpful assistant" },
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer" },
      { role: "user", content: "third question" },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {}) as any[]

    // The last system message plus the last TWO messages carry a breakpoint
    // (rolling double buffer): the prior turn's tail marker survives as the
    // read point while the new tail marker is the next write.
    const marked = result
      .map((msg, index) => ({ index, role: msg.role, hasCache: !!msg.providerOptions?.anthropic?.cacheControl }))
      .filter((m) => m.hasCache)

    expect(marked).toEqual([
      { index: 0, role: "system", hasCache: true },
      { index: 4, role: "assistant", hasCache: true },
      { index: 5, role: "user", hasCache: true },
    ])
    // No drifting midpoint marker on earlier turns.
    expect(result[2].providerOptions?.anthropic).toBeUndefined()
    expect(result[3].providerOptions?.anthropic).toBeUndefined()
  })

  test("content-level provider marks the last two messages regardless of role", () => {
    // Providers that reach applyCaching honor message-level markers (incl.
    // assistant). The unconditional prefill drop removes any TRAILING assistant
    // before caching, so a mid-conversation assistant (index 3) is the "regardless
    // of role" case: it still gets marked when it lands in the double-tail window.
    const model = createModel({
      providerID: "openrouter",
      api: { id: "anthropic/claude-sonnet-4", url: "https://openrouter.ai/api", npm: "@openrouter/ai-sdk-provider" },
    })
    const msgs = [
      { role: "system", content: [{ type: "text", text: "sys" }] },
      { role: "user", content: [{ type: "text", text: "first question" }] },
      { role: "assistant", content: [{ type: "text", text: "first answer" }] },
      { role: "assistant", content: [{ type: "text", text: "second answer" }] },
      { role: "user", content: [{ type: "text", text: "second question" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, model, {}) as any[]

    const hasMarker = (msg: any) =>
      !!msg.providerOptions?.openrouter ||
      msg.content?.some?.((c: any) => c.providerOptions?.openrouter)

    // The last two messages (index 3 assistant, 4 user) are both marked.
    expect(hasMarker(result[3])).toBe(true)
    expect(hasMarker(result[4])).toBe(true)
    // Earlier turns are not.
    expect(hasMarker(result[1])).toBe(false)
    expect(hasMarker(result[2])).toBe(false)
  })
})

describe("ProviderTransform.tools", () => {
  const createModel = (overrides: Partial<any> = {}): any => ({
    id: "test/test-model",
    providerID: "test",
    api: { id: "test-model", url: "https://api.test.com", npm: "@ai-sdk/openai" },
    name: "Test Model",
    ...overrides,
  })

  test("marks the last tool for anthropic", () => {
    const model = createModel({
      providerID: "anthropic",
      api: { id: "claude-sonnet-4", url: "https://api.anthropic.com", npm: "@ai-sdk/anthropic" },
    })
    const tools = { read: {}, write: {}, bash: {} } as Record<string, any>

    const result = ProviderTransform.tools(tools, model)

    expect(result.read.providerOptions).toBeUndefined()
    expect(result.write.providerOptions).toBeUndefined()
    expect(result.bash.providerOptions).toEqual({ anthropic: { cacheControl: { type: "ephemeral" } } })
  })

  test("threads cachePromptTTL 1h into the tool marker", () => {
    const model = createModel({
      providerID: "anthropic",
      api: { id: "claude-sonnet-4", url: "https://api.anthropic.com", npm: "@ai-sdk/anthropic" },
      cachePromptTTL: "1h",
    })
    const tools = { read: {}, bash: {} } as Record<string, any>

    const result = ProviderTransform.tools(tools, model)

    expect(result.bash.providerOptions).toEqual({ anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } } })
  })

  test("uses cachePoint shape for bedrock", () => {
    const model = createModel({
      providerID: "amazon-bedrock",
      api: { id: "anthropic.claude-sonnet-4", url: "https://api.test.com", npm: "@ai-sdk/amazon-bedrock" },
    })
    const tools = { read: {}, bash: {} } as Record<string, any>

    const result = ProviderTransform.tools(tools, model)

    expect(result.bash.providerOptions).toEqual({ bedrock: { cachePoint: { type: "default" } } })
  })

  test("uses copilot_cache_control shape for github-copilot", () => {
    const model = createModel({
      providerID: "github-copilot",
      api: { id: "claude-sonnet-4", url: "https://api.githubcopilot.com", npm: "@ai-sdk/github-copilot" },
    })
    const tools = { read: {}, bash: {} } as Record<string, any>

    const result = ProviderTransform.tools(tools, model)

    expect(result.bash.providerOptions).toEqual({ copilot: { copilot_cache_control: { type: "ephemeral" } } })
  })

  test("no marker for providers that do not support cache markers", () => {
    const model = createModel({
      providerID: "openai",
      api: { id: "gpt-4", url: "https://api.openai.com", npm: "@ai-sdk/openai" },
    })
    const tools = { read: {}, bash: {} } as Record<string, any>

    const result = ProviderTransform.tools(tools, model)

    expect(result.read.providerOptions).toBeUndefined()
    expect(result.bash.providerOptions).toBeUndefined()
  })

  test("no-op on empty tools", () => {
    const model = createModel({
      providerID: "anthropic",
      api: { id: "claude-sonnet-4", url: "https://api.anthropic.com", npm: "@ai-sdk/anthropic" },
    })
    expect(ProviderTransform.tools({}, model)).toEqual({})
  })
})

// docs/compose/spec/harness-model-defaults.md S2.4 — levels come from models.dev; the SDK package picks the shape.
describe("ProviderTransform.variants", () => {
  const model = (
    npm: string,
    efforts: string[] | undefined,
    opts: { apiID?: string; reasoningBudget?: boolean; reasoning?: boolean; output?: number } = {},
  ): any => ({
    id: "test/model",
    providerID: "test",
    api: { id: opts.apiID ?? "test/model", url: "https://api.test.com", npm },
    name: "Test Model",
    capabilities: {
      temperature: true,
      reasoning: opts.reasoning ?? true,
      attachment: false,
      toolcall: true,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
      ...(efforts ? { efforts, reasoningBudget: opts.reasoningBudget ?? false } : {}),
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 200_000, output: opts.output ?? 64_000 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2026-01-01",
  })

  const ALL_NPMS = [
    "@ai-sdk/openai",
    "@ai-sdk/azure",
    "@ai-sdk/openai-compatible",
    "@ai-sdk/gateway",
    "@ai-sdk/deepinfra",
    "venice-ai-sdk-provider",
    "@ai-sdk/cerebras",
    "@ai-sdk/togetherai",
    "@ai-sdk/xai",
    "@ai-sdk/groq",
    "@openrouter/ai-sdk-provider",
    "@ai-sdk/github-copilot",
    "@ai-sdk/anthropic",
    "@ai-sdk/google-vertex/anthropic",
    "@ai-sdk/amazon-bedrock",
    "@ai-sdk/google",
    "@ai-sdk/google-vertex",
    "@jerome-benoit/sap-ai-provider-v2",
  ]

  test("reasoning models without declared levels get none on every SDK", () => {
    for (const npm of ALL_NPMS) {
      // undeclared (config-only), always-on / toggle-only, budget-only
      expect(ProviderTransform.variants(model(npm, undefined))).toEqual({})
      expect(ProviderTransform.variants(model(npm, []))).toEqual({})
      expect(ProviderTransform.variants(model(npm, [], { reasoningBudget: true }))).toEqual({})
    }
  })

  test("model names never add or remove levels", () => {
    for (const apiID of ["gpt-5", "gpt-5.3-codex", "claude-opus-4-7", "gemini-3-pro", "deepseek-v4-pro", "kimi-k2.5", "grok-4"]) {
      expect(ProviderTransform.variants(model("@ai-sdk/openai-compatible", undefined, { apiID }))).toEqual({})
      expect(Object.keys(ProviderTransform.variants(model("@ai-sdk/openai-compatible", ["low", "max"], { apiID })))).toEqual([
        "low",
        "max",
      ])
    }
  })

  test("reasoning:false wins over a declaration", () => {
    expect(ProviderTransform.variants(model("@ai-sdk/openai", ["high"], { reasoning: false }))).toEqual({})
  })

  test("exactly the declared levels, in declared order", () => {
    expect(Object.keys(ProviderTransform.variants(model("@ai-sdk/openai", ["xhigh", "none", "minimal"])))).toEqual([
      "xhigh",
      "none",
      "minimal",
    ])
  })

  test("OpenAI Responses SDKs request a summary and encrypted reasoning", () => {
    for (const npm of ["@ai-sdk/openai", "@ai-sdk/azure"]) {
      expect(ProviderTransform.variants(model(npm, ["low"]))).toEqual({
        low: { reasoningEffort: "low", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] },
      })
    }
  })

  test("reasoningEffort SDKs pass the level through", () => {
    for (const npm of [
      "@ai-sdk/openai-compatible",
      "@ai-sdk/deepinfra",
      "venice-ai-sdk-provider",
      "@ai-sdk/cerebras",
      "@ai-sdk/togetherai",
      "@ai-sdk/xai",
      "@ai-sdk/groq",
    ]) {
      expect(ProviderTransform.variants(model(npm, ["high", "max"]))).toEqual({
        high: { reasoningEffort: "high" },
        max: { reasoningEffort: "max" },
      })
    }
  })

  test("OpenRouter nests the level under reasoning", () => {
    expect(ProviderTransform.variants(model("@openrouter/ai-sdk-provider", ["low"]))).toEqual({
      low: { reasoning: { effort: "low" } },
    })
  })

  test("SDKs without an effort field offer nothing", () => {
    for (const npm of ["@ai-sdk/mistral", "@ai-sdk/cohere", "@ai-sdk/perplexity", "test-unknown-sdk"]) {
      expect(ProviderTransform.variants(model(npm, ["high"]))).toEqual({})
    }
  })

  describe("Anthropic", () => {
    for (const npm of ["@ai-sdk/anthropic", "@ai-sdk/google-vertex/anthropic"]) {
      test(`${npm}: effort without a budget control uses adaptive thinking`, () => {
        expect(ProviderTransform.variants(model(npm, ["low", "max"]))).toEqual({
          low: { thinking: { type: "adaptive", display: "summarized" }, effort: "low" },
          max: { thinking: { type: "adaptive", display: "summarized" }, effort: "max" },
        })
      })

      test(`${npm}: budget-controlled models pair effort with budgeted thinking`, () => {
        expect(ProviderTransform.variants(model(npm, ["high"], { reasoningBudget: true }))).toEqual({
          high: { thinking: { type: "enabled", budgetTokens: 16_000 }, effort: "high" },
        })
        expect(ProviderTransform.variants(model(npm, ["high"], { reasoningBudget: true, output: 8_000 }))).toEqual({
          high: { thinking: { type: "enabled", budgetTokens: 3_999 }, effort: "high" },
        })
      })
    }

    test("the protocol has no none/minimal level", () => {
      expect(Object.keys(ProviderTransform.variants(model("@ai-sdk/anthropic", ["none", "minimal", "low", "high"])))).toEqual([
        "low",
        "high",
      ])
    })
  })

  test("Google SDKs set thinkingLevel", () => {
    for (const npm of ["@ai-sdk/google", "@ai-sdk/google-vertex"]) {
      expect(ProviderTransform.variants(model(npm, ["low"]))).toEqual({
        low: { thinkingConfig: { includeThoughts: true, thinkingLevel: "low" } },
      })
    }
  })

  test("Gateway picks the shape of the upstream named by the model-id prefix", () => {
    const npm = "@ai-sdk/gateway"
    expect(ProviderTransform.variants(model(npm, ["high"], { apiID: "anthropic/test-model" }))).toEqual({
      high: { thinking: { type: "adaptive" }, effort: "high" },
    })
    expect(ProviderTransform.variants(model(npm, ["high"], { apiID: "anthropic/test-model", reasoningBudget: true }))).toEqual({
      high: { thinking: { type: "enabled", budgetTokens: 16_000 }, effort: "high" },
    })
    expect(ProviderTransform.variants(model(npm, ["high"], { apiID: "google/test-model" }))).toEqual({
      high: { thinkingConfig: { includeThoughts: true, thinkingLevel: "high" } },
    })
    expect(ProviderTransform.variants(model(npm, ["high"], { apiID: "openai/test-model" }))).toEqual({
      high: { reasoningEffort: "high" },
    })
  })

  test("Copilot: Responses shape for GPT, reasoningEffort for Claude, nothing for Gemini", () => {
    const npm = "@ai-sdk/github-copilot"
    expect(ProviderTransform.variants(model(npm, ["high"], { apiID: "gpt-test" }))).toEqual({
      high: { reasoningEffort: "high", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] },
    })
    expect(ProviderTransform.variants(model(npm, ["high"], { apiID: "claude-test" }))).toEqual({
      high: { reasoningEffort: "high" },
    })
    expect(ProviderTransform.variants(model(npm, ["high"], { apiID: "gemini-test" }))).toEqual({})
  })

  test("Bedrock: Anthropic thinking vs maxReasoningEffort for other families", () => {
    const npm = "@ai-sdk/amazon-bedrock"
    expect(ProviderTransform.variants(model(npm, ["high"], { apiID: "us.anthropic.test-model-v1:0" }))).toEqual({
      high: { reasoningConfig: { type: "adaptive", maxReasoningEffort: "high", display: "summarized" } },
    })
    expect(
      ProviderTransform.variants(model(npm, ["high"], { apiID: "anthropic.test-model-v1:0", reasoningBudget: true })),
    ).toEqual({
      high: { reasoningConfig: { type: "enabled", budgetTokens: 16_000, maxReasoningEffort: "high" } },
    })
    expect(ProviderTransform.variants(model(npm, ["none", "low"], { apiID: "amazon.test-model-v1:0" }))).toEqual({
      low: { reasoningConfig: { type: "enabled", maxReasoningEffort: "low" } },
    })
  })

  test("SAP AI Core: shape per fronted family", () => {
    const npm = "@jerome-benoit/sap-ai-provider-v2"
    expect(ProviderTransform.variants(model(npm, ["high"], { apiID: "anthropic--test-model" }))).toEqual({
      high: { thinking: { type: "adaptive" }, effort: "high" },
    })
    expect(ProviderTransform.variants(model(npm, ["high"], { apiID: "gemini-test" }))).toEqual({
      high: { thinkingConfig: { includeThoughts: true, thinkingLevel: "high" } },
    })
    expect(ProviderTransform.variants(model(npm, ["high"], { apiID: "test-model" }))).toEqual({
      high: { reasoningEffort: "high" },
    })
  })
})

describe("ProviderTransform.configuredVariants", () => {
  const model = (npm: string, efforts?: string[]): any => ({
    id: "test/model",
    providerID: "test",
    api: { id: "test/model", url: "https://api.test.com", npm },
    name: "Test Model",
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: false,
      toolcall: true,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
      ...(efforts ? { efforts, reasoningBudget: false } : {}),
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 200_000, output: 64_000 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2026-01-01",
  })

  test("config deep-merges over declared levels and removes disabled ones", () => {
    const result = ProviderTransform.configuredVariants(model("@ai-sdk/openai", ["low", "high"]), {
      low: { disabled: true },
      high: { reasoningSummary: "detailed" },
      custom: { reasoningEffort: "medium", textVerbosity: "high" },
    })
    expect(result).toEqual({
      high: { reasoningEffort: "high", reasoningSummary: "detailed", include: ["reasoning.encrypted_content"] },
      custom: { reasoningEffort: "medium", textVerbosity: "high" },
    })
  })

  test("a config level that only names an effort gets the SDK shape; empty custom names are dropped", () => {
    expect(ProviderTransform.configuredVariants(model("@ai-sdk/openai-compatible"), { high: {}, fast: {} })).toEqual({
      high: { reasoningEffort: "high" },
    })
    expect(ProviderTransform.configuredVariants(model("@ai-sdk/anthropic"), { high: {}, none: {} })).toEqual({
      high: { thinking: { type: "adaptive", display: "summarized" }, effort: "high" },
    })
  })
})

// Regression: OpenAI's function-calling validator rejects discriminated-union
// tools with "schema must have type 'object' and not have 'oneOf'/'anyOf'/
// 'allOf'/'enum'/'not' at the top level." Adding `type: "object"` to a root
// anyOf is NOT enough — the union itself must be removed from the top level.
// The transform flattens variants into a single object, with the discriminator
// becoming an enum and per-variant required encoded in its description.
describe("ProviderTransform.schema - openai discriminated-union flatten", () => {
  const anyOfSchema = {
    anyOf: [
      {
        type: "object",
        properties: {
          action: { const: "create", description: "Operation" },
          summary: { type: "string", minLength: 1 },
          parent_id: { type: "string", minLength: 1 },
        },
        required: ["action", "summary"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { action: { const: "list" } },
        required: ["action"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          action: { const: "rename" },
          id: { type: "string", minLength: 1 },
          summary: { type: "string", minLength: 1 },
        },
        required: ["action", "id", "summary"],
        additionalProperties: false,
      },
    ],
  } as any

  test("openai providerID — flattens to single object, no oneOf/anyOf at root", () => {
    const result = ProviderTransform.schema({ providerID: "openai", api: { id: "gpt-4" } } as any, anyOfSchema) as any
    expect(result.type).toBe("object")
    expect(result.anyOf).toBeUndefined()
    expect(result.oneOf).toBeUndefined()
    expect(result.allOf).toBeUndefined()
    expect(result.additionalProperties).toBe(false)
  })

  test("openai — merges variant properties at root", () => {
    const result = ProviderTransform.schema({ providerID: "openai", api: { id: "gpt-4" } } as any, anyOfSchema) as any
    // All non-discriminator properties merged in (the flatten adds an
    // "(only when action=...)" prefix to descriptions; assert structurally).
    expect(result.properties.summary.type).toBe("string")
    expect(result.properties.summary.minLength).toBe(1)
    expect(result.properties.parent_id.type).toBe("string")
    expect(result.properties.parent_id.minLength).toBe(1)
    expect(result.properties.id.type).toBe("string")
    expect(result.properties.id.minLength).toBe(1)
  })

  test("openai — annotates each property with which actions own it", () => {
    const result = ProviderTransform.schema({ providerID: "openai", api: { id: "gpt-4" } } as any, anyOfSchema) as any
    // parent_id only appears in the "create" variant
    expect(result.properties.parent_id.description).toContain('only when action="create"')
    // id only appears in the "rename" variant
    expect(result.properties.id.description).toContain('only when action="rename"')
    // summary appears in both create and rename
    expect(result.properties.summary.description).toContain('only when action="create"|"rename"')
  })

  test("openai — discriminator becomes enum with per-variant required hints", () => {
    const result = ProviderTransform.schema({ providerID: "openai", api: { id: "gpt-4" } } as any, anyOfSchema) as any
    expect(result.properties.action.type).toBe("string")
    expect(result.properties.action.enum).toEqual(["create", "list", "rename"])
    expect(result.properties.action.description).toContain("create: requires summary")
    expect(result.properties.action.description).toContain("list: no extra required")
    expect(result.properties.action.description).toContain("rename: requires id, summary")
  })

  test("openai — only discriminator is required at root", () => {
    const result = ProviderTransform.schema({ providerID: "openai", api: { id: "gpt-4" } } as any, anyOfSchema) as any
    expect(result.required).toEqual(["action"])
  })

  test("@ai-sdk/openai-compatible npm — also flattens", () => {
    const result = ProviderTransform.schema(
      { providerID: "custom-router", api: { id: "x", npm: "@ai-sdk/openai-compatible" } } as any,
      anyOfSchema,
    ) as any
    expect(result.type).toBe("object")
    expect(result.anyOf).toBeUndefined()
  })

  test("azure providerID — also flattens", () => {
    const result = ProviderTransform.schema({ providerID: "azure", api: { id: "gpt-4" } } as any, anyOfSchema) as any
    expect(result.type).toBe("object")
    expect(result.anyOf).toBeUndefined()
  })

  test("anthropic — also flattens anyOf-rooted schema (bedrock proxy compatibility)", () => {
    const result = ProviderTransform.schema(
      { providerID: "anthropic", api: { id: "claude", npm: "@ai-sdk/anthropic" } } as any,
      anyOfSchema,
    ) as any
    expect(result.type).toBe("object")
    expect(result.anyOf).toBeUndefined()
  })

  test("openai — passes through schemas that are already type: object", () => {
    const flat = { type: "object", properties: { a: { type: "string" } }, required: ["a"] } as any
    const result = ProviderTransform.schema({ providerID: "openai", api: { id: "gpt-4" } } as any, flat) as any
    expect(result.type).toBe("object")
    expect(result.properties.a).toBeDefined()
    expect(result.anyOf).toBeUndefined()
  })
})

describe("ProviderTransform.schema - moonshot combiner sibling type", () => {
  // Real shape of the `operation` node emitted by task/actor/cron/session:
  // z.discriminatedUnion(...).meta({ type: "object" }) serializes to
  // { type: "object", anyOf: [...] } nested under a root strictObject (so
  // flattenDiscriminatedUnion leaves it alone). oneOf is also covered — the
  // transform handles it defensively.
  const nested = (combiner: "oneOf" | "anyOf") =>
    ({
      type: "object",
      properties: {
        operation: {
          type: "object",
          [combiner]: [
            {
              type: "object",
              properties: { action: { type: "string", const: "create" }, summary: { type: "string", minLength: 1 } },
              required: ["action", "summary"],
              additionalProperties: false,
            },
            {
              type: "object",
              properties: { action: { type: "string", const: "list" } },
              required: ["action"],
              additionalProperties: false,
            },
          ],
        },
      },
      required: ["operation"],
      additionalProperties: false,
    }) as any

  const moonshot = { providerID: "moonshotai", api: { id: "kimi-k2.7-code", npm: "@ai-sdk/openai-compatible" } } as any

  test("moonshotai — drops the parent type sitting next to oneOf", () => {
    const result = ProviderTransform.schema(moonshot, nested("oneOf")) as any
    expect(result.properties.operation.type).toBeUndefined()
    expect(Array.isArray(result.properties.operation.oneOf)).toBe(true)
    // Variants keep their own type, so the meaning is preserved.
    expect(result.properties.operation.oneOf.every((v: any) => v.type === "object")).toBe(true)
    // Root object is untouched.
    expect(result.type).toBe("object")
    expect(result.required).toEqual(["operation"])
  })

  test("moonshotai — drops the parent type sitting next to anyOf", () => {
    const result = ProviderTransform.schema(moonshot, nested("anyOf")) as any
    expect(result.properties.operation.type).toBeUndefined()
    expect(Array.isArray(result.properties.operation.anyOf)).toBe(true)
  })

  test("detects Kimi via model id even when the provider id is not moonshot (e.g. a gateway)", () => {
    const gateway = { providerID: "opencode", api: { id: "kimi-k2.7-code", npm: "@ai-sdk/openai-compatible" } } as any
    const result = ProviderTransform.schema(gateway, nested("oneOf")) as any
    expect(result.properties.operation.type).toBeUndefined()
  })

  test("pushes the parent type into a combiner item that lacks its own, keeping the item's own keys", () => {
    const schema = {
      type: "object",
      properties: {
        operation: {
          type: "object",
          anyOf: [
            { properties: { action: { const: "x" }, note: { type: "string" } }, required: ["action"] },
            { type: "object", properties: { action: { const: "y" } }, additionalProperties: false },
          ],
        },
      },
    } as any
    const result = ProviderTransform.schema(moonshot, schema) as any
    expect(result.properties.operation.type).toBeUndefined()
    // The typeless variant inherits the parent type WITHOUT losing its own keys.
    expect(result.properties.operation.anyOf[0].type).toBe("object")
    expect(result.properties.operation.anyOf[0].properties.action.const).toBe("x")
    expect(result.properties.operation.anyOf[0].properties.note.type).toBe("string")
    expect(result.properties.operation.anyOf[0].required).toEqual(["action"])
    // The already-typed variant is preserved untouched.
    expect(result.properties.operation.anyOf[1].type).toBe("object")
    expect(result.properties.operation.anyOf[1].properties.action.const).toBe("y")
    expect(result.properties.operation.anyOf[1].additionalProperties).toBe(false)
  })

  test("matches Moonshot via provider id 'kimi-for-coding' and via 'moonshot' in the model id", () => {
    // exercises the isMoonshot branches provider.includes('kimi') and apiID.includes('moonshot')
    const kfc = { providerID: "kimi-for-coding", api: { id: "k2", npm: "@ai-sdk/anthropic" } } as any
    expect((ProviderTransform.schema(kfc, nested("anyOf")) as any).properties.operation.type).toBeUndefined()
    const byModelId = { providerID: "custom", api: { id: "moonshot-v1-8k", npm: "@ai-sdk/openai-compatible" } } as any
    expect((ProviderTransform.schema(byModelId, nested("anyOf")) as any).properties.operation.type).toBeUndefined()
  })

  test("normalizes a combiner+type nested deep inside array items and additionalProperties", () => {
    const schema = {
      type: "object",
      properties: {
        list: { type: "array", items: { type: "object", anyOf: [{ type: "object", properties: { k: { const: "a" } } }] } },
        bag: { type: "object", additionalProperties: { type: "object", oneOf: [{ type: "object", properties: { k: { const: "b" } } }] } },
      },
    } as any
    const result = ProviderTransform.schema(moonshot, schema) as any
    expect(result.properties.list.items.type).toBeUndefined()
    expect(Array.isArray(result.properties.list.items.anyOf)).toBe(true)
    expect(result.properties.bag.additionalProperties.type).toBeUndefined()
    expect(Array.isArray(result.properties.bag.additionalProperties.oneOf)).toBe(true)
    // The array/object containers keep their own type.
    expect(result.properties.list.type).toBe("array")
    expect(result.properties.bag.type).toBe("object")
  })

  test("leaves a combiner that has NO sibling type untouched", () => {
    const schema = {
      type: "object",
      properties: { operation: { anyOf: [{ type: "object", properties: { a: { const: "x" } } }] } },
    } as any
    const result = ProviderTransform.schema(moonshot, schema) as any
    expect("type" in result.properties.operation).toBe(false)
    expect(result.properties.operation.anyOf[0].type).toBe("object")
  })

  test("non-moonshot models keep the parent type (guards the mimo/MiniMax stringify mitigation, #1371)", () => {
    const mimo = { providerID: "mimo", api: { id: "mimo-v2.5-pro", npm: "@ai-sdk/openai-compatible" } } as any
    const result = ProviderTransform.schema(mimo, nested("oneOf")) as any
    expect(result.properties.operation.type).toBe("object")
    expect(Array.isArray(result.properties.operation.oneOf)).toBe(true)
  })

  test("leaves allOf + type untouched (only anyOf/oneOf are rejected by Moonshot)", () => {
    const schema = {
      type: "object",
      properties: {
        operation: { type: "object", allOf: [{ type: "object", properties: { a: { type: "string" } } }] },
      },
    } as any
    const result = ProviderTransform.schema(moonshot, schema) as any
    expect(result.properties.operation.type).toBe("object")
    expect(Array.isArray(result.properties.operation.allOf)).toBe(true)
  })

  test("does not mutate the input schema", () => {
    const input = nested("anyOf")
    const snapshot = JSON.stringify(input)
    ProviderTransform.schema(moonshot, input)
    expect(JSON.stringify(input)).toBe(snapshot)
    expect(input.properties.operation.type).toBe("object")
  })
})

describe("ProviderTransform.message - non-array content guard (j.map is not a function)", () => {
  const anthropicModel = {
    id: "anthropic/claude-3-5-sonnet",
    providerID: "anthropic",
    api: {
      id: "claude-3-5-sonnet-20241022",
      url: "https://api.anthropic.com",
      npm: "@ai-sdk/anthropic",
    },
    name: "Claude 3.5 Sonnet",
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: true },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0.003, output: 0.015, cache: { read: 0.0003, write: 0.00375 } },
    limit: { context: 200000, output: 8192 },
    status: "active",
    options: {},
    headers: {},
  } as any

  const genericModel = {
    id: "openai/gpt-4o",
    providerID: "openai",
    api: { id: "gpt-4o", url: "https://api.openai.com", npm: "@ai-sdk/openai" },
    name: "GPT-4o",
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0.005, output: 0.015, cache: { read: 0.0025, write: 0.005 } },
    limit: { context: 128000, output: 4096 },
    status: "active",
    options: {},
    headers: {},
  } as any

  test("string content is left unchanged (strings are valid ModelMessage content)", () => {
    const msgs = [{ role: "user", content: "Hello" }] as any[]
    const result = ProviderTransform.message(msgs, genericModel, {})
    expect(result).toHaveLength(1)
    expect(result[0].content).toBe("Hello")
  })

  test("empty string content is left unchanged", () => {
    const msgs = [
      { role: "assistant", content: "" },
      { role: "user", content: "next" },
    ] as any[]
    const result = ProviderTransform.message(msgs, anthropicModel, {})
    // The empty string assistant gets dropped by normalizeMessages (anthropic
    // filtering), so only the user message remains.
    expect(result).toHaveLength(1)
    expect(result[0].content).toBe("next")
  })

  test("undefined content is normalized to a NON-EMPTY array (crash guard + content invariant)", () => {
    const msgs = [{ role: "user", content: undefined }] as any[]
    const result = ProviderTransform.message(msgs, genericModel, {})
    expect(result).toHaveLength(1)
    // The crash guard still holds: content is always an array so `.map()` is safe.
    expect(Array.isArray(result[0].content)).toBe(true)
    // ...but it must NOT be blanked to `[]`. A user message with empty content is
    // rejected by Bedrock/Anthropic ("user messages must have non-empty content"),
    // and dropping it instead would end the request on an assistant (prefill 400).
    // Invalid user content is therefore BACKFILLED with a minimal text turn.
    expect((result[0].content as any[]).length).toBeGreaterThan(0)
    expect((result[0].content as any[])[0]).toMatchObject({ type: "text", text: "Continue." })
  })

  test("null content is normalized to a NON-EMPTY array (crash guard + content invariant)", () => {
    const msgs = [{ role: "user", content: null }] as any[]
    const result = ProviderTransform.message(msgs, genericModel, {})
    expect(result).toHaveLength(1)
    // The crash guard still holds: content is always an array so `.map()` is safe.
    expect(Array.isArray(result[0].content)).toBe(true)
    // ...but it must NOT be blanked to `[]`. A user message with empty content is
    // rejected by Bedrock/Anthropic ("user messages must have non-empty content"),
    // and dropping it instead would end the request on an assistant (prefill 400).
    // Invalid user content is therefore BACKFILLED with a minimal text turn.
    expect((result[0].content as any[]).length).toBeGreaterThan(0)
    expect((result[0].content as any[])[0]).toMatchObject({ type: "text", text: "Continue." })
  })

  test("object content is normalized to a NON-EMPTY array (crash guard + content invariant)", () => {
    const msgs = [{ role: "user", content: { type: "text", text: "oops" } }] as any[]
    const result = ProviderTransform.message(msgs, genericModel, {})
    expect(result).toHaveLength(1)
    // The crash guard still holds: content is always an array so `.map()` is safe.
    expect(Array.isArray(result[0].content)).toBe(true)
    // ...but it must NOT be blanked to `[]`. A user message with empty content is
    // rejected by Bedrock/Anthropic ("user messages must have non-empty content"),
    // and dropping it instead would end the request on an assistant (prefill 400).
    // Invalid user content is therefore BACKFILLED with a minimal text turn.
    expect((result[0].content as any[]).length).toBeGreaterThan(0)
    expect((result[0].content as any[])[0]).toMatchObject({ type: "text", text: "Continue." })
  })

  test("already-array content passes through unchanged", () => {
    const msgs = [{ role: "user", content: [{ type: "text", text: "Hello" }] }] as any[]
    const result = ProviderTransform.message(msgs, genericModel, {})
    expect(result).toHaveLength(1)
    expect(result[0].content).toEqual([{ type: "text", text: "Hello" }])
  })

  test("mixed: string user + array assistant + undefined all survive", () => {
    const msgs = [
      { role: "user", content: "Hello" },
      { role: "assistant", content: [{ type: "text", text: "Hi!" }] },
      { role: "user", content: undefined },
    ] as any[]
    const result = ProviderTransform.message(msgs, genericModel, {})
    // String user and array assistant survive; undefined user gets []
    expect(result.length).toBeGreaterThanOrEqual(2)
    expect(result[0].content).toBe("Hello")
    expect(Array.isArray(result[1].content)).toBe(true)
  })

  test("object/undefined/null content does not throw (the original j.map bug)", () => {
    const msgs = [
      { role: "user", content: { some: "object" } },
      { role: "assistant", content: undefined },
      { role: "user", content: null },
    ] as any[]
    expect(() => ProviderTransform.message(msgs, genericModel, {})).not.toThrow()
  })

  // Policy pin, not a reachability claim: tool messages are always built with
  // array content, so this input does not occur in normal use. It is pinned
  // because normalizeContentArray must agree with ensureNonEmptyContent, which
  // deliberately leaves tool messages untouched — injecting a text part into a
  // tool message breaks tool_use/tool_result pairing (trading one 400 for
  // another), and `content: []` is itself illegal for a tool result.
  test("a tool message with non-array content is never text-backfilled", () => {
    const msgs = [
      { role: "user", content: [{ type: "text", text: "run it" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "bash", input: {} }] },
      { role: "tool", content: undefined },
    ] as any[]
    const tool = ProviderTransform.message(msgs, genericModel, {}).find((m) => m.role === "tool")
    expect(tool).toBeDefined()
    expect(Array.isArray(tool!.content) && tool!.content.some((p: any) => p.type === "text")).toBe(false)
  })

  // Strengthens the pin above, which only rules out a TEXT part and would still
  // pass if tool content were rewritten to `[]` — the other outcome the policy
  // rejects (an empty tool content is itself illegal for providers that require
  // the result block). Assert the value is the SAME reference, i.e. untouched.
  test("POLICY PIN: non-array tool content is left byte-identical, not rewritten to [] (all invalid shapes)", () => {
    for (const content of [undefined, null, { type: "tool-result", value: "x" }]) {
      const msgs = [
        { role: "user", content: [{ type: "text", text: "run it" }] },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "bash", input: {} }] },
        { role: "tool", content },
      ] as any[]
      const tool = ProviderTransform.message(msgs, genericModel, {}).find((m) => m.role === "tool")
      expect(tool).toBeDefined()
      expect(tool!.content).toBe(content as any)
    }
  })

  // The two guards in this file that decide what to do with a provider-rejectable
  // message must not disagree about the tool role — that disagreement was the
  // finding. Pin the agreement itself, so changing only one of them fails here.
  test("POLICY PIN: normalizeContentArray and ensureNonEmptyContent agree on a non-array tool message", () => {
    const msgs = [{ role: "tool", content: undefined }] as any[]
    expect(ProviderTransform.ensureNonEmptyContent(msgs)[0].content).toBeUndefined()
    expect(ProviderTransform.message(msgs, genericModel, {}).find((m) => m.role === "tool")?.content).toBeUndefined()
  })
})

describe("ProviderTransform.message - interleaved field: openrouter exclusion", () => {
  const openrouterModel = {
    id: "openrouter/anthropic/claude-sonnet-4",
    providerID: "openrouter",
    api: {
      id: "anthropic/claude-sonnet-4",
      url: "https://openrouter.ai/api",
      npm: "@openrouter/ai-sdk-provider",
    },
    name: "Claude Sonnet 4",
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: { field: "reasoning_content" },
    },
    cost: { input: 0.001, output: 0.002, cache: { read: 0.0001, write: 0.0002 } },
    limit: { context: 200000, output: 8192 },
    status: "active",
    options: {},
    headers: {},
  } as any

  test("openrouter is excluded from interleaved field injection", () => {
    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Thinking..." },
          { type: "text", text: "Answer" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, openrouterModel, {})

    // Reasoning parts should be LEFT IN content (not extracted to providerOptions.openaiCompatible)
    const assistantContent = result[0].content as any[]
    expect(assistantContent).toHaveLength(2)
    expect(assistantContent[0].type).toBe("reasoning")
    expect(assistantContent[0].text).toBe("Thinking...")
    expect(assistantContent[1].type).toBe("text")
    expect(assistantContent[1].text).toBe("Answer")
    // The interleaved field must NOT be set on the message (openrouter excluded)
    expect(result[0].providerOptions?.openaiCompatible?.reasoning_content).toBeUndefined()
  })
})

describe("ProviderTransform.message - interleaved field: empty reasoning still sets the field", () => {
  test("empty reasoning_content is echoed back (DeepSeek-style)", () => {
    const deepseekModel = {
      id: "deepseek/deepseek-chat",
      providerID: "deepseek",
      api: {
        id: "deepseek-chat",
        url: "https://api.deepseek.com",
        npm: "@ai-sdk/openai-compatible",
      },
      name: "DeepSeek Chat",
      capabilities: {
        temperature: true,
        reasoning: true,
        attachment: false,
        toolcall: true,
        input: { text: true, audio: false, image: false, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: { field: "reasoning_content" },
      },
      cost: { input: 0.001, output: 0.002, cache: { read: 0.0001, write: 0.0002 } },
      limit: { context: 128000, output: 8192 },
      status: "active",
      options: {},
      headers: {},
    } as any

    const msgs = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "" },
          { type: "text", text: "Hello" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, deepseekModel, {})

    expect(result[0].content).toEqual([{ type: "text", text: "Hello" }])
    // The field MUST be set even when reasoningText is empty
    expect(result[0].providerOptions?.openaiCompatible?.reasoning_content).toBe("")
  })
})

// Regression suite for the live Bedrock 400
// `messages.<N>: user messages must have non-empty content`.
//
// Root mechanism (verified verbatim against ai@6.0.168, convertToLanguageModelMessage):
// the SDK's USER branch strips empty text parts with no backfill —
//   .filter((part) => part.type !== "text" || part.text !== "")
// — and it runs AFTER every ProviderTransform step. So a user message whose only
// text part is "" leaves our transform looking like a healthy length-1 array and
// arrives at the provider as `content: []`.
//
// Every test asserts BOTH invariants together, because fixing either one alone
// re-opens the other's 400:
//   (1) no message reaches the provider with empty content, and
//   (2) the request still ends with a user/tool message (no assistant prefill).
describe("ProviderTransform.message - non-empty content invariant (paired with the prefill invariant)", () => {
  const modelFor = (npm: string, providerID = "anthropic", apiID = "claude-opus-5") =>
    ({
      id: `${providerID}/${apiID}`,
      providerID,
      api: { id: apiID, url: "https://example.invalid", npm },
      name: apiID,
      capabilities: {
        temperature: true,
        reasoning: false,
        attachment: true,
        toolcall: true,
        input: { text: true, audio: false, image: true, video: false, pdf: true },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0.003, output: 0.015, cache: { read: 0.0003, write: 0.00375 } },
      limit: { context: 200000, output: 8192 },
      status: "active",
      options: {},
      headers: {},
    }) as any

  // Emptiness as the PROVIDER sees it: replicate the AI SDK's user-content filter
  // so these assertions catch the real failure shape, not just `content.length`.
  const sdkVisible = (msg: any) => {
    if (typeof msg.content === "string") return msg.content === "" ? [] : [{ type: "text", text: msg.content }]
    if (!Array.isArray(msg.content)) return []
    if (msg.role !== "user") return msg.content
    return msg.content.filter((p: any) => !p || p.type !== "text" || p.text !== "")
  }

  const expectBothInvariants = (result: any[]) => {
    const empty = result
      .map((m, i) => ({ i, role: m.role, visible: sdkVisible(m).length }))
      .filter((r) => r.visible === 0)
    expect(empty).toEqual([])
    // Prefill invariant: must not end with an assistant message.
    expect(result.length).toBeGreaterThan(0)
    expect(result[result.length - 1].role).not.toBe("assistant")
  }

  // The exact shape captured off the wire in the live incident: a content-bearing
  // assistant followed by a user turn that the SDK would empty to `content: []`.
  const liveIncidentShape = () => [
    { role: "user", content: [{ type: "text", text: "how many open PRs?" }] },
    {
      role: "assistant",
      content: [{ type: "text", text: "## 8 个 OPEN PR ..." }],
    },
    { role: "user", content: [{ type: "text", text: "" }] },
  ] as any[]

  for (const npm of ["@ai-sdk/anthropic", "@ai-sdk/amazon-bedrock", "@ai-sdk/openai-compatible", "@ai-sdk/openai"]) {
    test(`history ending in a content-bearing assistant + SDK-emptied user turn is repaired (${npm})`, () => {
      const result = ProviderTransform.message(liveIncidentShape(), modelFor(npm), {})
      expectBothInvariants(result)
      // The user turn is BACKFILLED, never dropped — dropping it would end the
      // request on the assistant and trade this 400 for the prefill 400.
      const last = result[result.length - 1]
      expect(last.role).toBe("user")
      // The assistant's completed reply is still present.
      expect(JSON.stringify(result)).toContain("## 8 个 OPEN PR")
    })
  }

  test("history ending in a content-bearing assistant (no trailing user) keeps the reply and appends a user turn", () => {
    const msgs = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "## 8 个 OPEN PR ..." }] },
    ] as any[]

    const result = ProviderTransform.message(msgs, modelFor("@ai-sdk/anthropic"), {})
    expectBothInvariants(result)
    expect(JSON.stringify(result)).toContain("## 8 个 OPEN PR")
  })

  test("a message whose parts are all non-convertible/ignored (empty array content) is repaired, not dropped into a prefill", () => {
    const msgs = [
      { role: "user", content: [{ type: "text", text: "start" }] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      // Every part was ignored/non-convertible upstream — arrives already empty.
      { role: "user", content: [] },
    ] as any[]

    const result = ProviderTransform.message(msgs, modelFor("@ai-sdk/openai-compatible"), {})
    expectBothInvariants(result)
    expect(result[result.length - 1].role).toBe("user")
  })

  test("an empty text part carrying a cache_control marker is still repaired (SDK strips it despite providerOptions)", () => {
    const msgs = [
      { role: "assistant", content: [{ type: "text", text: "reply" }] },
      {
        role: "user",
        content: [{ type: "text", text: "", providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } }],
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, modelFor("@ai-sdk/anthropic"), {})
    expectBothInvariants(result)
  })

  for (const bad of [undefined, null, { some: "object" }] as any[]) {
    test(`ModelMessage arriving with content=${JSON.stringify(bad) ?? "undefined"} is backfilled for user, not blanked`, () => {
      const msgs = [
        { role: "user", content: [{ type: "text", text: "start" }] },
        { role: "assistant", content: [{ type: "text", text: "reply" }] },
        { role: "user", content: bad },
      ] as any[]

      const result = ProviderTransform.message(msgs, modelFor("@ai-sdk/anthropic"), {})
      expectBothInvariants(result)
      expect(result[result.length - 1].role).toBe("user")
    })
  }

  test("empty-string user content is backfilled rather than removed", () => {
    const msgs = [
      { role: "assistant", content: [{ type: "text", text: "reply" }] },
      { role: "user", content: "" },
    ] as any[]

    const result = ProviderTransform.message(msgs, modelFor("@ai-sdk/openai"), {})
    expectBothInvariants(result)
  })

  test("empty assistant residue is dropped and the prefill invariant still holds", () => {
    const msgs = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [] },
    ] as any[]

    const result = ProviderTransform.message(msgs, modelFor("@ai-sdk/anthropic"), {})
    expectBothInvariants(result)
    expect(result).toHaveLength(1)
    expect(result[0].role).toBe("user")
  })

  test("a trailing tool message is left alone and satisfies both invariants", () => {
    const msgs = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call_1", toolName: "read", input: {} }],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "call_1", toolName: "read", output: { type: "text", value: "ok" } }],
      },
    ] as any[]

    const result = ProviderTransform.message(msgs, modelFor("@ai-sdk/anthropic"), {})
    expectBothInvariants(result)
    expect(result[result.length - 1].role).toBe("tool")
  })
})

describe("ProviderTransform.message - end-to-end through the AI SDK's own wire conversion", () => {
  // The strongest form of the regression: run our transform output through the
  // real ai@6 prompt conversion and assert the WIRE payload has no empty content.
  // This is the layer that produced the incident and that unit-level assertions on
  // `content.length` cannot see.
  test("no wire message has empty content, and the wire still ends with a user turn", async () => {
    const { convertToLanguageModelPrompt } = await import("ai/internal")
    const model = {
      id: "anthropic/claude-opus-5",
      providerID: "anthropic",
      // Deliberately NOT @ai-sdk/anthropic: the anthropic-only empty-part filter in
      // normalizeMessages would mask the defect. The live incident hit a
      // Bedrock-backed gateway on a non-anthropic npm, which had no protection.
      api: { id: "claude-opus-5", url: "https://example.invalid", npm: "@ai-sdk/openai-compatible" },
      name: "claude-opus-5",
      capabilities: {
        temperature: true,
        reasoning: false,
        attachment: true,
        toolcall: true,
        input: { text: true, audio: false, image: true, video: false, pdf: true },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: { input: 0.003, output: 0.015, cache: { read: 0.0003, write: 0.00375 } },
      limit: { context: 200000, output: 8192 },
      status: "active",
      options: {},
      headers: {},
    } as any

    const msgs = [
      { role: "user", content: [{ type: "text", text: "how many open PRs?" }] },
      { role: "assistant", content: [{ type: "text", text: "## 8 个 OPEN PR ..." }] },
      { role: "user", content: [{ type: "text", text: "" }] },
    ] as any[]

    const out = ProviderTransform.message(msgs, model, {})
    const wire = (await convertToLanguageModelPrompt({
      prompt: { messages: out, system: undefined },
      supportedUrls: {},
      download: undefined,
    })) as any[]

    const empty = wire
      .map((m, i) => ({ i, role: m.role, len: Array.isArray(m.content) ? m.content.length : -1 }))
      .filter((r) => r.len === 0)
    expect(empty).toEqual([])
    expect(wire[wire.length - 1].role).not.toBe("assistant")
  })
})

describe("prompt image count across user and native tool results", () => {
  test.each(["tool", "assistant"] as const)(
    "drops oldest images on %s while preserving result IDs and non-image content",
    (role) => {
      const previous = Flag.MIMOCODE_MAX_PROMPT_IMAGES
      Flag.MIMOCODE_MAX_PROMPT_IMAGES = 2
      try {
        const model = ProviderTest.model()
        model.capabilities.input.image = true
        model.capabilities.input.pdf = true
        const messages: ModelMessage[] = [
          { role: "user", content: [{ type: "image", image: "https://example.com/old.png" }] },
          {
            role,
            content: [
              {
                type: "tool-result",
                toolCallId: "call-image",
                toolName: "screenshot",
                output: {
                  type: "content",
                  value: [
                    { type: "text", text: "Screenshot result" },
                    { type: "image-data", mediaType: "image/png", data: "AQID" },
                    { type: "file-data", mediaType: "image/png", data: "AQID" },
                    { type: "file-data", mediaType: "application/pdf", data: "JVBERg==" },
                    { type: "image-url", url: "https://example.com/recent.png" },
                  ],
                },
              },
            ],
          },
          { role: "user", content: [{ type: "image", image: "https://example.com/new.png" }] },
        ]
        const result = ProviderTransform.message(messages, model, {})
        expect(result[0]!.content).toEqual([
          { type: "text", text: "[Image omitted: exceeds the configured limit of 2 prompt image(s).]" },
        ])
        const part = result[1]!.content[0]
        expect(part).toMatchObject({
          type: "tool-result",
          toolCallId: "call-image",
          output: {
            type: "content",
            value: [
              { type: "text", text: "Screenshot result" },
              { type: "text", text: "[Image omitted: exceeds the configured limit of 2 prompt image(s).]" },
              { type: "text", text: "[Image omitted: exceeds the configured limit of 2 prompt image(s).]" },
              { type: "file-data", mediaType: "application/pdf", data: "JVBERg==" },
              { type: "image-url", url: "https://example.com/recent.png" },
            ],
          },
        })
        expect(result[2]).toEqual(messages[2])
        expect(JSON.stringify(messages)).not.toContain("Image omitted")
      } finally {
        Flag.MIMOCODE_MAX_PROMPT_IMAGES = previous
      }
    },
  )
})
