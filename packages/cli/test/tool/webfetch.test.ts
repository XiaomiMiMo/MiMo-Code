import { describe, expect, test } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/unstable/http"
import { Agent } from "../../src/agent/agent"
import { Truncate } from "../../src/tool"
import { Instance } from "../../src/project/instance"
import { WebFetchTool } from "../../src/tool/webfetch"
import { SessionID, MessageID } from "../../src/session/schema"

const projectRoot = path.join(import.meta.dir, "../..")

const ctx = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make("message"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

async function withFetch(fetch: (req: Request) => Response | Promise<Response>, fn: (url: URL) => Promise<void>) {
  using server = Bun.serve({ port: 0, fetch })
  await fn(server.url)
}

function exec(args: { url: string; format?: "text" | "markdown" | "html"; timeout?: number }) {
  return WebFetchTool.pipe(
    Effect.flatMap((info) => info.init()),
    Effect.flatMap((tool) => tool.execute(args, ctx)),
    Effect.provide(Layer.mergeAll(FetchHttpClient.layer, Truncate.defaultLayer, Agent.defaultLayer)),
    Effect.runPromise,
  )
}

describe("tool.webfetch", () => {
  test("omitting format converts HTML to Markdown", async () => {
    await withFetch(
      () => new Response("<p><strong>example</strong></p>", { headers: { "content-type": "text/html" } }),
      async (url) => {
        await Instance.provide({
          directory: projectRoot,
          fn: async () => {
            expect((await exec({ url: url.href })).output).toBe("**example**")
          },
        })
      },
    )
  })

  const maxBytes = 5 * 1024 * 1024
  for (const [name, size, timeout, error] of [
    ["times out while reading an unfinished body", 1024, 0.5, "Request timed out"],
    ["rejects chunked overflow before EOF", maxBytes + 1, 3, "Response too large"],
  ] as const) {
    test(
      name,
      async () => {
        const cancelled = Promise.withResolvers<void>()
        await withFetch(
          () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array(size))
                },
                cancel() {
                  cancelled.resolve()
                },
              }),
            ),
          async (url) => {
            await Instance.provide({
              directory: projectRoot,
              fn: async () => {
                await expect(exec({ url: url.href, format: "text", timeout })).rejects.toThrow(error)
                await cancelled.promise
              },
            })
          },
        )
      },
      8000,
    )
  }

  test("accepts exactly 5 MiB over HTTP", async () => {
    await withFetch(
      () => new Response(new Uint8Array(maxBytes), { headers: { "content-type": "image/png" } }),
      async (url) => {
        await Instance.provide({
          directory: projectRoot,
          fn: async () => {
            const result = await exec({ url: url.href, format: "html" })
            expect(result.attachments?.[0].url.length).toBe(
              "data:image/png;base64,".length + 4 * Math.ceil(maxBytes / 3),
            )
          },
        })
      },
    )
  })

  test("rejects a compressed response exceeding the decoded limit", async () => {
    const bytes = Bun.gzipSync(new Uint8Array(maxBytes + 1))
    await withFetch(
      () => new Response(bytes, { headers: { "content-encoding": "gzip" } }),
      async (url) => {
        await Instance.provide({
          directory: projectRoot,
          fn: async () => {
            await expect(exec({ url: url.href, format: "text" })).rejects.toThrow("Response too large")
          },
        })
      },
    )
  })

  test("handles a successful response without a body", async () => {
    await withFetch(
      () => new Response(null, { status: 204 }),
      async (url) => {
        await Instance.provide({
          directory: projectRoot,
          fn: async () => {
            const result = await exec({ url: url.href, format: "text" })
            expect(result.output).toBe("")
          },
        })
      },
    )
  })

  test("returns image responses as file attachments", async () => {
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    await withFetch(
      () => new Response(bytes, { status: 200, headers: { "content-type": "IMAGE/PNG; charset=binary" } }),
      async (url) => {
        await Instance.provide({
          directory: projectRoot,
          fn: async () => {
            const result = await exec({ url: new URL("/image.png", url).toString(), format: "markdown" })
            expect(result.output).toBe("Image fetched successfully")
            expect(result.attachments).toBeDefined()
            expect(result.attachments?.length).toBe(1)
            expect(result.attachments?.[0].type).toBe("file")
            expect(result.attachments?.[0].mime).toBe("image/png")
            expect(result.attachments?.[0].url.startsWith("data:image/png;base64,")).toBe(true)
            expect(result.attachments?.[0]).not.toHaveProperty("id")
            expect(result.attachments?.[0]).not.toHaveProperty("sessionID")
            expect(result.attachments?.[0]).not.toHaveProperty("messageID")
          },
        })
      },
    )
  })

  test("keeps svg as text output", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>hello</text></svg>'
    await withFetch(
      () =>
        new Response(svg, {
          status: 200,
          headers: { "content-type": "image/svg+xml; charset=UTF-8" },
        }),
      async (url) => {
        await Instance.provide({
          directory: projectRoot,
          fn: async () => {
            const result = await exec({ url: new URL("/image.svg", url).toString(), format: "html" })
            expect(result.output).toContain("<svg")
            expect(result.attachments).toBeUndefined()
          },
        })
      },
    )
  })

  test("keeps text responses as text output", async () => {
    await withFetch(
      () =>
        new Response("hello from webfetch", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      async (url) => {
        await Instance.provide({
          directory: projectRoot,
          fn: async () => {
            const result = await exec({ url: new URL("/file.txt", url).toString(), format: "text" })
            expect(result.output).toBe("hello from webfetch")
            expect(result.attachments).toBeUndefined()
          },
        })
      },
    )
  })
})
