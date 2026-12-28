import path from "path"
import { Global } from "../global"

export const TRUNCATION_DIR = path.join(Global.Path.data, "tool-output")

export function isTruncationPath(file: unknown): file is string {
  if (typeof file !== "string" || !file.startsWith(TRUNCATION_DIR + path.sep)) return false
  return /^tool_[a-zA-Z0-9]{1,64}$/.test(file.slice(TRUNCATION_DIR.length + 1))
}
