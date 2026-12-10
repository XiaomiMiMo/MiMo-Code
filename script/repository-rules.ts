import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

export type Finding = { rule: string; detail: string; line: number }

const MIGRATION_RE = /^packages\/cli\/migration\/[^/]+\/migration\.sql$/
const SOURCE_TS_RE = /^packages\/[^/]+\/(?:src|test)\/.*\.tsx?$/
const CLI_SRC_TS_RE = /^packages\/cli\/src\/.*\.tsx?$/
const EXCLUDED_RE = /(?:\/\.bundle\/|\/fixtures?\/|\.gen\.tsx?$|\.d\.ts$)/
const USER_PATH_RE =
  /(?:[A-Z]:[\\/]+Users[\\/]+|\/(?:Users|home)\/)(?!example\b|test(?:user)?\b|runner\b|user\b|alice\b|bob\b|foo\b|bar\b)[\w.-]+[\\/]/i
const BUN_PORTABLE_CALLS = new Set([
  "Bun.CryptoHasher",
  "Bun.file",
  "Bun.write",
  "Bun.serve",
  "Bun.spawn",
  "Bun.spawnSync",
])

// Frozen LF SHA-256 prefixes (16 hex chars) for all already-shipped SQLite migrations.
export const SHIPPED_MIGRATION_HASHES: Readonly<Record<string, string>> = {
  "20260127222353_familiar_lady_ursula": "30e179e4c29b97cc",
  "20260211171708_add_project_commands": "d8dd043540753fd5",
  "20260213144116_wakeful_the_professor": "738a920a0fd2afd3",
  "20260225215848_workspace": "1b63add3b6fd46b2",
  "20260227213759_add_session_workspace_id": "08353511afa89d18",
  "20260228203230_blue_harpoon": "66bf50d953d8efb7",
  "20260303231226_add_workspace_fields": "9366bd1666d87aec",
  "20260309230000_move_org_to_state": "dd3502975c9f78fa",
  "20260312043431_session_message_cursor": "71bbfd6f63313f47",
  "20260323234822_events": "17da72f0b3dbe6e0",
  "20260410174513_workspace-name": "f3185e7fd7fa6b93",
  "20260413175956_chief_energizer": "3065cab13997c0ca",
  "20260422160000_context_inheritance": "7e25353b7677cf59",
  "20260422170000_task_registry": "28b586282c46e572",
  "20260423145421_remove_session_entry": "a074ecc04e8fde97",
  "20260515000000_actor_rename": "8ea784718e77c30f",
  "20260515010000_memory_fts": "77b0344fcf331928",
  "20260515020000_user_task": "4a0a8339250a69bb",
  "20260519000000_last_checkpoint_message_id": "a8fd8e37cfdda342",
  "20260521000000_message_agent_id": "9ffad3879235a7dc",
  "20260521000100_actor_registry_v6": "6771b37a9bcd813e",
  "20260521010000_memory_fts_v6": "d8457137a7b9bf03",
  "20260521020000_memory_fts_triggers": "e05ffb721cfa6ac0",
  "20260526000000_agent_id_main": "763a3cf084228409",
  "20260527000000_actor_lifecycle": "2aa50060f8f46786",
  "20260527000100_inbox": "0629cda88f6d1e58",
  "20260529000000_task_todo_redesign": "47780a39e7623e25",
  "20260603000000_task_in_progress_owner": "29d502f72e0eb3bd",
  "20260603000000_workflow_run": "57aaee5614bab1e8",
  "20260604000000_workflow_script_sha": "bc3029cb2a5644f0",
  "20260608000000_claude_import": "a24984f5681beed5",
  "20260608010000_claude_import_message_ids": "9a00f2479e4c314c",
  "20260609000000_history_fts": "aeb314f858fdce4f",
  "20260609230000_workflow_agent_timeout": "b48b86c4b01c3a52",
  "20260612000000_external_import": "3cd5cb78766bcb55",
  "20260614000000_permission_grant": "cb1a4bb7c8dd155a",
  "20260714000000_actor_registry_instance_id": "e53c31ae3ab49e61",
  "20260729000000_actor_registry_last_activity_time": "1404e5bc154f4b86",
  "20260821000000_session_prompt": "8248ce617f953a74",
  "20260824000000_auto_worktree_hint": "421d36c948e6c9fb",
  "20260829000000_session_prefix_snapshot": "2c0c9ebc98c7f67d",
  "20260831000000_session_prefix_tools": "1f97efdb89128686",
  "20260901000000_session_title_authority": "6d61421fd4072257",
  "20260907000000_title_reconsideration": "17015af38c74d156",
  "20260907191745_actor_result_reference": "78331b6f1aa89841",
  "20260908000000_history_media_rebuild": "40dcddcb9ba821c3",
  "20260908000000_session_title_scope": "45ae0f70c0a62290",
  "20260914010000_history_index_version": "8fd091310d109db4",
  "20260914020000_history_all_content": "56600f58af996363",
  "20260914030000_history_remove_kind": "0cc5d215bc5a727a",
  "20260914040000_history_part_content": "7b85bb8b884b3e15",
  "20260915010000_history_chunk_bodies": "86f443516e772957",
  "20260916000000_history_single_row_index": "ebf1b844d5b8cdcf",
  "20261011000000_history_fts_kind": "8557cd44219db19f",
  "20261012000000_history_cjk_unigram": "944b23196e8963c3",
  "20261013000000_inbox_queue": "17a5591ce7ef484e",
  "20261102000000_memory_cjk_unigram": "e159949278e9efcc",
  "20261103000000_remove_session_share": "4041b3f504903544",
}

function lfHash16(text: string) {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex").slice(0, 16)
}

function isAllowedCopilotImporter(file: string) {
  return (
    file === "packages/cli/src/provider/provider.ts" ||
    file === "packages/cli/src/provider/transform.ts" ||
    file.startsWith("packages/cli/src/provider/sdk/copilot/") ||
    file.startsWith("packages/cli/test/provider/")
  )
}

function hasTextImportAttribute(clauses: ts.ImportAttributes | undefined, tree: ts.SourceFile) {
  if (!clauses) return false
  return clauses.elements.some(
    (el) =>
      el.name.getText(tree) === "type" &&
      ts.isStringLiteral(el.value) &&
      el.value.text === "text",
  )
}

export function inspect(file: string, content: string, portable: boolean): Finding[] {
  const hits: Finding[] = []
  const tree = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true)
  const add = (node: ts.Node, rule: string, detail: string) =>
    hits.push({ rule, detail, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1 })

  const mod = path.posix.basename(file, ".ts")
  const hasInfoSchema = tree.statements.some(
    (s) =>
      ts.isVariableStatement(s) &&
      s.declarationList.declarations.some((d) => d.name.getText(tree) === "Info"),
  )
  if (
    /^packages\/cli\/src\/config\/[^/]+\.ts$/.test(file) &&
    hasInfoSchema &&
    mod !== "index" &&
    mod !== "config" &&
    !tree.statements.some(
      (s) =>
        ts.isExportDeclaration(s) &&
        s.exportClause &&
        ts.isNamespaceExport(s.exportClause) &&
        s.moduleSpecifier &&
        ts.isStringLiteral(s.moduleSpecifier) &&
        s.moduleSpecifier.text === "./" + mod,
    )
  ) {
    add(tree, "config-self-export", mod)
  }

  let legacyUnsafeBusCount = 0
  const visit = (node: ts.Node, effectGenerator: boolean) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) add(node, "explicit-any", "any")

    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text
      if (spec.includes("sdk/copilot") && !isAllowedCopilotImporter(file)) {
        add(node.moduleSpecifier, "copilot-sdk-boundary", spec)
      }
      if (/\.(?:m?js|tsx?)$/.test(spec) && hasTextImportAttribute(node.attributes, tree)) {
        add(node.moduleSpecifier, "no-js-text-import", spec)
      }
    }

    if (ts.isFunctionLike(node)) {
      const call = node.parent
      effectGenerator =
        ts.isFunctionExpression(node) &&
        Boolean(node.asteriskToken) &&
        ts.isCallExpression(call) &&
        /^Effect\.(?:gen|fnUntraced|fn)(?:\(.*\))?$/.test(call.expression.getText(tree))
    }

    if (effectGenerator && ts.isTryStatement(node) && node.catchClause) {
      add(node, "effect-catch", "catch in Effect generator")
    }

    if (portable && (ts.isNewExpression(node) || ts.isCallExpression(node))) {
      const callee = node.expression.getText(tree)
      if (BUN_PORTABLE_CALLS.has(callee)) {
        add(node.expression, "node-portable-core", callee)
      }
    }

    if (
      file.startsWith("packages/cli/src/") &&
      ts.isCallExpression(node) &&
      /(?:^|\.)unsafeAsBusEvent$/.test(node.expression.getText(tree))
    ) {
      legacyUnsafeBusCount += 1
      if (!(file === "packages/cli/src/session/session.ts" && legacyUnsafeBusCount === 1)) {
        add(node.expression, "unsafe-sync-bus-publish", "unsafeAsBusEvent")
      }
    }

    if (
      /^packages\/cli\/test\/.*\.test\.tsx?$/.test(file) &&
      ts.isCallExpression(node) &&
      node.expression.getText(tree) === "ManagedRuntime.make"
    ) {
      add(node.expression, "test-managed-runtime", "ManagedRuntime.make")
    }

    if (
      ts.isCallExpression(node) &&
      /^Effect\.try(?:Promise)?$/.test(node.expression.getText(tree)) &&
      node.arguments[0] &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      let tryNode: ts.Expression | undefined
      let catchNode: ts.Expression | undefined
      for (const prop of node.arguments[0].properties) {
        if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
          if (prop.name.text === "try") tryNode = prop.initializer
          if (prop.name.text === "catch") catchNode = prop.initializer
        }
      }
      if (tryNode && catchNode) {
        const catchTxt = catchNode.getText(tree)
        const match = /\bnew\s+([A-Z][A-Za-z0-9_]*)\s*\(/.exec(catchTxt)
        if (match) {
          const errClass = match[1]!
          if (tryNode.getText(tree).includes(`new ${errClass}(`) && !catchTxt.includes(`instanceof ${errClass}`)) {
            add(catchNode, "effect-try-double-wrap", errClass)
          }
        }
      }
    }

    if (file.endsWith(".sql.ts") && ts.isCallExpression(node) && node.expression.getText(tree) === "sqliteTable") {
      const columns = node.arguments[1]
      if (columns && ts.isObjectLiteralExpression(columns)) {
        for (const p of columns.properties) {
          if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
            const col = p.name.text
            if (!/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(col)) {
              add(p.name, "column-snake-case", col)
            }
            let builder = p.initializer
            while (ts.isCallExpression(builder) && ts.isPropertyAccessExpression(builder.expression)) {
              builder = builder.expression.expression
            }
            if (ts.isCallExpression(builder) && ts.isIdentifier(builder.expression)) {
              const name = builder.arguments[0]
              if (name && ts.isStringLiteral(name) && name.text === col) {
                add(name, "column-redundant-name", col)
              }
            }
          }
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, effectGenerator))
  }

  visit(tree, false)
  return hits
}

function hasTypeFlag(type: ts.Type, flag: ts.TypeFlags): boolean {
  return type.isUnion() ? type.types.some((t) => (t.flags & flag) !== 0) : (type.flags & flag) !== 0
}

function isAnyOrUnknown(type: ts.Type): boolean {
  return (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0
}

function hasOptionalChain(node: ts.Node): boolean {
  return ts.isOptionalChain(node) || (ts.isPropertyAccessExpression(node) && hasOptionalChain(node.expression))
}

export function inspectTypedProgram(program: ts.Program, targetAbsFiles: ReadonlySet<string>): Map<string, Finding[]> {
  const checker = program.getTypeChecker()
  const out = new Map<string, Finding[]>()

  for (const sf of program.getSourceFiles()) {
    const norm = path.resolve(sf.fileName)
    if (!targetAbsFiles.has(norm)) continue
    const findings: Finding[] = []
    const add = (node: ts.Node, rule: string, detail: string) =>
      findings.push({ rule, detail, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 })

    const visit = (node: ts.Node) => {
      if (ts.isAsExpression(node)) {
        const srcT = checker.getTypeAtLocation(node.expression)
        const dstT = checker.getTypeFromTypeNode(node.type)
        if (
          !isAnyOrUnknown(srcT) &&
          !isAnyOrUnknown(dstT) &&
          hasTypeFlag(srcT, ts.TypeFlags.Null) &&
          hasTypeFlag(dstT, ts.TypeFlags.Undefined) &&
          !hasTypeFlag(dstT, ts.TypeFlags.Null)
        ) {
          add(node, "nullable-as-undefined-cast", node.getText(sf).slice(0, 80))
        }
      }
      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)
      ) {
        const isUndef = (x: ts.Node) => ts.isIdentifier(x) && x.text === "undefined"
        const target = isUndef(node.right) ? node.left : isUndef(node.left) ? node.right : undefined
        if (target && hasOptionalChain(target)) {
          const t = checker.getTypeAtLocation(target)
          if (!isAnyOrUnknown(t) && hasTypeFlag(t, ts.TypeFlags.Null) && hasTypeFlag(t, ts.TypeFlags.Undefined)) {
            add(node, "nullable-optional-undefined-check", node.getText(sf).slice(0, 80))
          }
        }
      }
      ts.forEachChild(node, visit)
    }

    visit(sf)
    out.set(norm, findings)
  }
  return out
}

export function portableFiles(files: Set<string>, read: (file: string) => string) {
  const seen = new Set<string>()
  const visit = (file: string) => {
    if (seen.has(file) || !files.has(file) || file.endsWith(".macro.ts")) return
    seen.add(file)
    const body = read(file)
    for (const imp of ts.preProcessFile(body, true, true).importedFiles) {
      const name = imp.fileName
      if (!name.startsWith(".") && !name.startsWith("@/")) continue
      const rel = name.startsWith("@/")
        ? "packages/cli/src/" + name.slice(2)
        : path.posix.join(path.posix.dirname(file), name)
      const found = [rel, rel.replace(/\.js$/, ".ts"), rel + ".ts", rel + ".tsx", rel + "/index.ts"].find((p) =>
        files.has(p),
      )
      if (found && CLI_SRC_TS_RE.test(found) && !found.includes("/cli/cmd/tui/")) visit(found)
    }
  }
  visit("packages/cli/src/node.ts")
  return seen
}

const ZERO_TOLERANCE_RULES = new Set([
  "config-self-export",
  "copilot-sdk-boundary",
  "no-js-text-import",
  "column-snake-case",
  "column-redundant-name",
  "effect-try-double-wrap",
  "nullable-as-undefined-cast",
  "nullable-optional-undefined-check",
])

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
}

function names(value: string) {
  return value.split("\0").filter(Boolean)
}

export function checkShippedMigrations(repoRoot: string, enforceCompleteSet = true): string[] {
  const errors: string[] = []
  for (const [dir, expectedHash] of Object.entries(SHIPPED_MIGRATION_HASHES)) {
    const rel = `packages/cli/migration/${dir}/migration.sql`
    const full = path.join(repoRoot, rel)
    if (!existsSync(full)) {
      if (enforceCompleteSet) errors.push(`${rel}: shipped migration missing`)
      continue
    }
    const actual = lfHash16(readFileSync(full, "utf8"))
    if (actual !== expectedHash) {
      errors.push(`${rel}: shipped migration modified (expected ${expectedHash}, got ${actual})`)
    }
  }
  return errors
}

export function check(base: string, repoRoot = process.cwd()): string[] {
  if (!/^(?:HEAD(?:\^|~1)?|[a-f0-9]{7,64})$/.test(base)) throw new Error("Expected a comparison commit")
  const committed = new Set(names(git(repoRoot, ["ls-tree", "-rz", "--name-only", base])))
  const untracked = names(git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]))
  const files = new Set([...names(git(repoRoot, ["ls-files", "-z"])), ...untracked].filter((f) => existsSync(path.join(repoRoot, f))))
  const changed = new Set([...names(git(repoRoot, ["diff", "--no-renames", "--name-only", "-z", base])), ...untracked])
  const fromDisk = (f: string) => readFileSync(path.join(repoRoot, f), "utf8")
  const before = (f: string) => git(repoRoot, ["show", `${base}:${f}`])

  const hasFullMigrationDir = existsSync(path.join(repoRoot, "packages/cli/migration/20260127222353_familiar_lady_ursula/migration.sql"))
  const errors = checkShippedMigrations(repoRoot, hasFullMigrationDir)

  for (const file of changed) {
    if (MIGRATION_RE.test(file) && committed.has(file)) {
      errors.push(`${file}: shipped migration changed relative to ${base}`)
    }
    if (!files.has(file)) continue
    if (/^(?:\.github\/(?:actions|workflows)\/.*\.ya?ml|script\/.*\.ts)$/.test(file)) {
      const mutable = (v: string) =>
        v
          .split(/\r?\n/)
          .filter(
            (l) =>
              /^\s*(?:(?:-\s+)?run:\s*)?(?:bun|npm|pnpm|yarn)\s+(?:i|install|add)\b/.test(l) &&
              !/(?:--frozen-lockfile|--immutable|(?:-g|--global)\s)/.test(l),
          ).length
      if (mutable(fromDisk(file)) > (committed.has(file) ? mutable(before(file)) : 0)) {
        errors.push(`${file}: install project dependencies from the locked graph (--frozen-lockfile)`)
      }
    }
    if (/\.(?:md|tsx?|txt|sh)$/.test(file)) {
      const personalPaths = (v: string) => v.split(/\r?\n/).filter((l) => USER_PATH_RE.test(l)).length
      if (personalPaths(fromDisk(file)) > (committed.has(file) ? personalPaths(before(file)) : 0)) {
        errors.push(`${file}: added a machine-specific home path; use synthetic paths like /tmp/example`)
      }
    }
  }

  const candidates = [...changed].filter((f) => files.has(f) && SOURCE_TS_RE.test(f) && !EXCLUDED_RE.test(f))
  const portable = candidates.length ? portableFiles(files, fromDisk) : new Set<string>()

  for (const file of candidates) {
    const allowance = new Map<string, number>()
    if (committed.has(file)) {
      for (const item of inspect(file, before(file), portable.has(file))) {
        if (ZERO_TOLERANCE_RULES.has(item.rule)) continue
        const key = `${item.rule}:${item.detail}`
        allowance.set(key, (allowance.get(key) ?? 0) + 1)
      }
    }
    for (const item of inspect(file, fromDisk(file), portable.has(file))) {
      const key = `${item.rule}:${item.detail}`
      const rem = allowance.get(key) ?? 0
      if (rem > 0) allowance.set(key, rem - 1)
      else errors.push(`${file}:${item.line}: ${key}`)
    }
  }

  const cliSrcChanged = candidates.filter((f) => CLI_SRC_TS_RE.test(f))
  const cliTsconfig = path.join(repoRoot, "packages/cli/tsconfig.json")
  if (cliSrcChanged.length > 0 && existsSync(cliTsconfig)) {
    const cfgFile = ts.readConfigFile(cliTsconfig, ts.sys.readFile)
    const parsed = ts.parseJsonConfigFileContent(cfgFile.config, ts.sys, path.dirname(cliTsconfig))
    const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options })
    const absMap = new Map(cliSrcChanged.map((rel) => [path.resolve(repoRoot, rel), rel]))
    const typedFindings = inspectTypedProgram(program, new Set(absMap.keys()))
    for (const [abs, items] of typedFindings) {
      const rel = absMap.get(abs)!
      for (const item of items) {
        errors.push(`${rel}:${item.line}: ${item.rule}:${item.detail}`)
      }
    }
  }

  return [...new Set(errors)]
}

if (import.meta.main) {
  const fromEvent = process.env.REPO_RULES_BASE
  const base = fromEvent && !/^0+$/.test(fromEvent) ? fromEvent : (process.argv[2] ?? "HEAD")
  const errors = check(base)
  if (errors.length) {
    console.error(errors.join("\n"))
    process.exitCode = 1
  }
}
