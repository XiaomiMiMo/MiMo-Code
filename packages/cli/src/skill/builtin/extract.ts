import path from "path"
import { Effect } from "effect"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import { Flag } from "@/flag/flag"
import { Path as GlobalPath } from "@/global"
import { InstallationLocal, InstallationVersion } from "@/installation/version"
import { Log } from "@/util"
import { loadBuiltinBundle } from "./bundle.macro" with { type: "macro" }
import { loadBuiltinBundle as loadBuiltinBundleDev } from "./bundle.macro"

export const OFFICIAL_SKILL_NAMES = new Set([
  "docx-official",
  "pdf-official",
  "pptx-official",
  "xlsx-official",
  "html-to-video-pipeline",
])

export const AGENT_CLI_SKILL_NAMES = new Set(["claude-code", "codex", "grok-build"])

export function shouldExtractBuiltinSkill(
  name: string,
  opts?: { disableOfficialSkills?: boolean; enableAgentCliSkills?: boolean },
): boolean {
  const disableOfficial = opts?.disableOfficialSkills ?? Flag.MIMOCODE_DISABLE_OFFICIAL_SKILLS
  const enableAgentCli = opts?.enableAgentCliSkills ?? Flag.MIMOCODE_ENABLE_AGENT_CLI_SKILLS
  if (disableOfficial && OFFICIAL_SKILL_NAMES.has(name)) return false
  if (!enableAgentCli && AGENT_CLI_SKILL_NAMES.has(name)) return false
  return true
}

export function builtinSkillRoot() {
  return path.join(GlobalPath.data, "builtin_skills", InstallationVersion, "skills")
}

function safeLoadBuiltinBundle() {
  try {
    return loadBuiltinBundle()
  } catch(e) {
    if (e instanceof ReferenceError) {
      return loadBuiltinBundleDev()
    }
    throw e
  }
}
const BUILTIN_BUNDLE = safeLoadBuiltinBundle()

const log = Log.create({ service: "skill.builtin" })

export const extractBuiltinBundle = Effect.fn("Skill.extractBuiltinBundle")(function* (
  fsys: AppFileSystem.Interface,
) {
  const skillsRoot = builtinSkillRoot()
  const root = path.dirname(skillsRoot)
  const marker = path.join(root, ".extracted")
  const enabled = new Set(Object.keys(BUILTIN_BUNDLE).filter((name) => shouldExtractBuiltinSkill(name)))
  const markerContent = JSON.stringify({ version: InstallationVersion, skills: Array.from(enabled).toSorted() })

  if (
    !InstallationLocal &&
    (yield* fsys.existsSafe(marker)) &&
    (yield* fsys.readFileString(marker).pipe(Effect.orElseSucceed(() => ""))) === markerContent
  )
    return root

  // Retired skills must not remain discoverable from a previous extraction.
  yield* fsys.ensureDir(skillsRoot)
  yield* Effect.forEach(
    (yield* fsys.readDirectoryEntries(skillsRoot)).filter(
      (entry) => entry.type === "directory" && !enabled.has(entry.name),
    ),
    (entry) => fsys.remove(path.join(skillsRoot, entry.name), { recursive: true }),
    { discard: true },
  )

  for (const [skillName, files] of Object.entries(BUILTIN_BUNDLE)) {
    if (!enabled.has(skillName)) continue
    const skillDir = path.join(skillsRoot, skillName)
    for (const [relPath, content] of Object.entries(files)) {
      yield* fsys.writeWithDirs(path.join(skillDir, relPath), content)
    }
  }
  yield* fsys.writeWithDirs(marker, markerContent)
  log.info("extracted builtin skills", { root })
  return root
})
