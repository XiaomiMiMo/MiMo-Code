import type { Argv } from "yargs"
import { UI } from "../ui"
import * as prompts from "@clack/prompts"
import { AppRuntime } from "@/effect/app-runtime"
import { Installation } from "../../installation"
import { InstallationVersion } from "../../installation/version"

export const UpgradeCommand = {
  command: "upgrade [target]",
  describe: "upgrade mimocode to the latest or a specific version",
  builder: (yargs: Argv) => {
    return yargs
      .positional("target", {
        describe: "version to upgrade to, for ex '0.1.48' or 'v0.1.48'",
        type: "string",
      })
      .option("method", {
        alias: "m",
        describe: "installation method to use",
        type: "string",
        choices: ["curl", "npm", "pnpm", "bun", "brew", "choco", "scoop"] as const,
      })
  },
  handler: async (args: { target?: string; method?: Installation.Method }) => {
    UI.empty()
    UI.println(UI.logo("  "))
    UI.empty()
    prompts.intro("Upgrade")
    const method =
      args.method ??
      (Installation.isHomebrewInstall(process.execPath)
        ? "brew"
        : await AppRuntime.runPromise(Installation.Service.use((svc) => svc.method())))
    if (method === "brew") {
      if (args.target) {
        prompts.log.error("Homebrew does not support requesting a specific version here.")
        process.exitCode = 1
      }
      prompts.outro("Run `brew upgrade mimo-code` to install the latest version.")
      return
    }
    if (method === "unknown") {
      prompts.log.error(`mimocode is installed to ${process.execPath} and may be managed by a package manager`)
      if (!process.stdin.isTTY) {
        prompts.cancel("Cannot prompt without a terminal. Specify the installation method with --method.")
        process.exitCode = 1
        return
      }
      const install = await prompts.select({
        message: "Install anyways?",
        options: [
          { label: "Yes", value: true },
          { label: "No", value: false },
        ],
        initialValue: false,
      })
      if (!install) {
        prompts.outro("Done")
        return
      }
    }
    prompts.log.info("Using method: " + method)
    const target = args.target
      ? args.target.replace(/^v/, "")
      : await AppRuntime.runPromise(Installation.Service.use((svc) => svc.latest(method)))

    if (InstallationVersion === target) {
      prompts.log.warn(`mimocode upgrade skipped: ${target} is already installed`)
      prompts.outro("Done")
      return
    }

    prompts.log.info(`From ${InstallationVersion} → ${target}`)
    const spinner = prompts.spinner()
    spinner.start("Upgrading...")
    const err = await AppRuntime.runPromise(Installation.Service.use((svc) => svc.upgrade(method, target))).catch(
      (err) => err,
    )
    if (err) {
      spinner.stop("Upgrade failed", 1)
      if (err instanceof Installation.UpgradeFailedError) {
        // necessary because choco only allows install/upgrade in elevated terminals
        if (method === "choco" && err.stderr.includes("not running from an elevated command shell")) {
          prompts.log.error("Please run the terminal as Administrator and try again")
        } else {
          prompts.log.error(err.stderr)
        }
      } else if (err instanceof Error) prompts.log.error(err.message)
      prompts.outro("Done")
      return
    }
    spinner.stop("Upgrade complete")
    prompts.outro("Done")
  },
}
