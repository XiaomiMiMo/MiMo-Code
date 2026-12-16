#!/usr/bin/env bun

import { Script } from "../../../script/meta.ts"
import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const dir = path.resolve(__dirname, "..")

process.chdir(dir)

await import("./generate.ts")

// Load migrations from migration directories
const migrationDirs = (
  await fs.promises.readdir(path.join(dir, "migration"), {
    withFileTypes: true,
  })
)
  .filter((entry) => entry.isDirectory() && /^\d{4}\d{2}\d{2}\d{2}\d{2}\d{2}/.test(entry.name))
  .map((entry) => entry.name)
  .sort()

const migrations = await Promise.all(
  migrationDirs.map(async (name) => {
    const file = path.join(dir, "migration", name, "migration.sql")
    const sql = await Bun.file(file).text()
    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(name)
    const timestamp = match
      ? Date.UTC(
          Number(match[1]),
          Number(match[2]) - 1,
          Number(match[3]),
          Number(match[4]),
          Number(match[5]),
          Number(match[6]),
        )
      : 0
    return { sql, timestamp, name }
  }),
)
console.log(`Loaded ${migrations.length} migrations`)

async function buildOrFail(label: string, config: Parameters<typeof Bun.build>[0]) {
  const result = await Bun.build(config)
  if (!result.success) {
    for (const log of result.logs) console.error(log)
    throw new Error(`Bun.build failed for ${label}`)
  }
}

await buildOrFail("node", {
  target: "node",
  entrypoints: ["./src/node.ts"],
  outdir: "./dist/node",
  format: "esm",
  sourcemap: "linked",
  external: ["jsonc-parser", "@lydell/node-pty"],
  define: {
    MIMOCODE_MIGRATIONS: JSON.stringify(migrations),
    MIMOCODE_VERSION: `'${Script.version}'`,
    MIMOCODE_CHANNEL: `'${Script.channel}'`,
  },
  files: {
    "opencode-web-ui.gen.ts": "",
  },
})

// Desktop data migration loads this standalone entry in a worker thread: it must stay free of
// engine globals (paths, logging, the Database singleton) and of any external package.
await buildOrFail("migration-node", {
  target: "node",
  entrypoints: ["./src/migration-node.ts"],
  outdir: "./dist/node",
  format: "esm",
  sourcemap: "linked",
})

console.log("Build complete")
