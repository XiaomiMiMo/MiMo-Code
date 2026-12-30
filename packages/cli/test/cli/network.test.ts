import { describe, expect, test } from "bun:test"
import yargs from "yargs"
import { resolveNetworkOptionsNoConfig, withNetworkOptions } from "../../src/cli/network"

describe("network port resolution", () => {
  const config = { server: { port: 4096 } }

  test.each([0, 5123])("uses --port=%i instead of the configured port", (port) => {
    const args = withNetworkOptions(yargs([`--port=${port}`])).parseSync()

    expect(resolveNetworkOptionsNoConfig(args, config).port).toBe(port)
  })

  test("uses the configured port when --port is omitted", () => {
    const args = withNetworkOptions(yargs([])).parseSync()

    expect(resolveNetworkOptionsNoConfig(args, config).port).toBe(4096)
  })

  test("uses an ephemeral port when neither the flag nor config sets one", () => {
    const args = withNetworkOptions(yargs([])).parseSync()

    expect(resolveNetworkOptionsNoConfig(args).port).toBe(0)
  })
})
