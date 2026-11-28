import { parseArgs, helpText } from "./args.ts"
import { detectEnvironment } from "./detect.ts"
import { createRuntime } from "./runtime.ts"
import { createPrompter, createUi } from "./ui.ts"
import { createPlainPresentation } from "./ui-mode.ts"
import { buildTopMenu, hasExplicitCommand, type TopMenuState } from "./ui/menu.ts"
import { formatTopLevelFailure } from "./ui/format.ts"
import { packageVersion, githubLatest, npmLatest } from "./versions.ts"
import { createCancelToken } from "./cancel.ts"
import { createChildRegistry } from "./children.ts"
import {
  InstallerLockBusyError,
  InstallerLockLostError,
  acquireInstallerLock,
} from "./lock.ts"
import type { InstallerLock } from "./lock.ts"
import type {
  CliOptions,
  Logger,
  OperationContext,
  Presentation,
  Prompter,
  Runtime,
  Ui,
  VersionInfo,
} from "./types.ts"
import { runSetup } from "./setup.ts"
import { runStatus } from "./status.ts"
import { runUpdate } from "./update.ts"
import { runRepair } from "./repair.ts"
import { runDoctor } from "./doctor.ts"
import { runUninstall } from "./uninstall.ts"

export interface MainDependencies {
  runtime?: Runtime
  log?: Logger
  ui?: Ui
  prompt?: Prompter
  /** Test seam; production acquires the user-scoped installer lock. */
  lock?: InstallerLock
}

const MUTATING_COMMANDS: ReadonlySet<CliOptions["command"]> = new Set(["setup", "update", "repair", "uninstall"])
const JSON_COMMANDS: ReadonlySet<CliOptions["command"]> = new Set(["status", "doctor"])

function loggerFor(dependencies: MainDependencies): Logger {
  return dependencies.log ?? {
    out: (message) => process.stdout.write(`${message}\n`),
    err: (message) => process.stderr.write(`${message}\n`),
  }
}

async function execute(command: CliOptions["command"], ctx: OperationContext): Promise<number> {
  switch (command) {
    case "setup": return runSetup(ctx)
    case "status": return runStatus(ctx)
    case "update": return runUpdate(ctx)
    case "repair": return runRepair(ctx)
    case "doctor": return runDoctor(ctx)
    case "uninstall": return runUninstall(ctx)
  }
}

/** Restore the terminal on abnormal exit (raw mode off, cursor shown). */
function restoreTerminal(stream: NodeJS.WriteStream = process.stdout, json = false): void {
  try {
    const stdin = process.stdin
    if (stdin.isTTY && typeof stdin.setRawMode === "function") stdin.setRawMode(false)
  } catch { /* already restored */ }
  // Never write escapes into piped/JSON output: they corrupt the document.
  if (json || !stream.isTTY) return
  try {
    stream.write("\u001b[0m\u001b[?25h")
  } catch { /* best effort */ }
}

/**
 * The classic top-level menu is only offered for a bare invocation
 * (`npx opencode-spotify` with no command word) on an interactive terminal.
 * Explicit commands, JSON output, dry runs, pre-approved runs (`--yes`),
 * and non-interactive streams keep the direct behavior: bare means setup.
 */
function shouldShowTopMenu(options: CliOptions, stdinTTY: boolean): boolean {
  if (options.nonInteractive || options.json || options.dryRun || options.yes) return false
  return stdinTTY
}

function menuState(ctx: OperationContext): TopMenuState {
  const detection = ctx.detection
  return {
    installerVersion: ctx.installerVersion,
    windows: detection.windows,
    windowsVersion: detection.windowsVersion,
    arch: detection.arch,
    node: detection.node,
    openCodeVersion: detection.opencode.version,
    pluginInstalled: ctx.versions.plugin.installed ?? detection.opencode.plugin.version,
    pluginLatest: ctx.versions.plugin.latest,
    pluginLatestBeta: ctx.versions.plugin.latestBeta ?? null,
    pluginLocal: detection.opencode.plugin.local,
    pluginState: detection.opencode.plugin.state ?? (detection.opencode.plugin.registered ? "registered" : "absent"),
    spicetifyInstalled: detection.spicetify.version,
    spicetifyLatest: ctx.versions.spicetify.latest,
  }
}

/**
 * Bare-invocation classic menu. Prints the 2-line header plus the
 * environment summary, then either the fresh-install menu
 * (Install OpenCode Spotify / Check status / Exit) or the existing-install
 * status plus the 4-item menu
 * (Update / Repair installation / Uninstall / Exit). Sequential
 * line-by-line output only: no repaints, no clipping.
 */
export async function runTopMenu(ctx: OperationContext): Promise<number> {  const menu = buildTopMenu(menuState(ctx))
  // main() already printed the single banner header; the menu adds only the
  // environment summary plus current status lines, then the choices.
  ctx.ui.line(menu.envSummary)
  for (const line of menu.statusLines) ctx.ui.line(line)
  const labels = menu.choices.map((choice) => ({ label: choice.label, value: choice.value }))
  const selected = await ctx.prompt.choose("Select an option:", labels)
  if (ctx.cancel.requested) return 130
  // A closed prompt (Ctrl+C / EOF) exits cleanly without changes.
  if (!selected || selected === "exit") return 0
  switch (selected) {
    case "install": return runSetup(ctx)
    case "status": return runStatus(ctx)
    case "update": return runUpdate(ctx)
    case "repair": return runRepair(ctx)
    case "uninstall": return runUninstall(ctx)
    default: return 0
  }
}

export async function main(argv: string[], dependencies: MainDependencies = {}): Promise<number> {
  const version = packageVersion(import.meta.url)
  const parsed = parseArgs(argv)
  const log = loggerFor(dependencies)
  if (parsed.error) {
    log.err(`Error: ${parsed.error}`)
    log.err("Run npx opencode-spotify --help for usage.")
    return 2
  }
  const options = parsed.options
  if (options.version) {
    log.out(version)
    return 0
  }
  if (options.help) {
    log.out(helpText())
    return 0
  }
  // JSON is a single machine-readable document. Mutating commands have no JSON
  // contract, and muting their output would hide errors while still mutating.
  if (options.json && !JSON_COMMANDS.has(options.command)) {
    log.err(`Error: --json is supported for ${[...JSON_COMMANDS].join(" and ")} only; ${options.command} has no JSON document.`)
    return 2
  }

  const cancel = createCancelToken()
  const children = createChildRegistry()
  const runtime = dependencies.runtime ?? createRuntime({ children, cancel })
  // UX-1: the CLI is pure classic sequential text. There is no Ink/React
  // presentation anymore: every run uses the plain presentation (numbered
  // readline prompts + line-by-line output), which never repaints, never
  // leaves ghost frames, and never clips errors with `...`.
  let presentation: Presentation | undefined
  let ui: Ui
  let prompt: Prompter
  if (dependencies.ui ?? dependencies.prompt) {
    ui = dependencies.ui ?? createUi(log, { color: options.color, json: options.json })
    prompt = dependencies.prompt ?? createPrompter(log)
  } else {
    presentation = createPlainPresentation(log, { color: options.color, json: options.json })
    ui = presentation.ui
    prompt = presentation.prompt
  }
  // JSON mode is noninteractive by definition: a prompt must never write into
  // the single machine-readable document.
  if (!dependencies.prompt) options.nonInteractive = options.nonInteractive || options.json || !process.stdin.isTTY
  if (options.command === "uninstall" && options.removeCredentials && options.nonInteractive && !options.yes && !options.dryRun) {
    log.err("Error: --remove-credentials requires --yes in noninteractive mode")
    return 2
  }

  // Cooperative signal handling: the first signal requests cancellation and
  // lets a protected step finish; a second signal (or deadline) forces exit.
  let forceTimer: ReturnType<typeof setTimeout> | undefined
  const forceExit = async () => {
    cancel.force()
    try { await children.killAll("shutdown", { graceMs: 2_000 }) } catch { /* best effort */ }
    restoreTerminal(process.stdout, options.json)
    process.exit(130)
  }
  const onSignal = (signal: NodeJS.Signals) => {
    if (!cancel.requested) {
      cancel.request(signal === "SIGTERM" ? "sigterm" : "sigint")
      forceTimer = setTimeout(() => { void forceExit() }, 10_000)
      forceTimer.unref?.()
      return
    }
    void forceExit()
  }
  const sigint = () => onSignal("SIGINT")
  const sigterm = () => onSignal("SIGTERM")
  const onExit = () => restoreTerminal(process.stdout, options.json)
  // `on` (not `once`): a second signal must reach the force branch.
  process.on("SIGINT", sigint)
  process.on("SIGTERM", sigterm)
  process.once("exit", onExit)

  let lock: InstallerLock | undefined
  try {
    ui.banner(version, runtime.platform === "win32")
    // Mutating commands hold the installer lock before the first detection,
    // so the pre-operation detection runs once (not twice: before + after the
    // acquire). Read-only commands never touch the lock.
    const explicit = hasExplicitCommand(argv)
    const bareMenu = !explicit && shouldShowTopMenu(options, !!process.stdin.isTTY)
    // The classic menu can dispatch to a mutating command, so the lock must
    // be held before detection whenever the menu may run.
    const mutating = (MUTATING_COMMANDS.has(options.command) && !options.dryRun) || bareMenu
    if (mutating) {
      lock = dependencies.lock ?? await acquireInstallerLock({ command: options.command })
      await lock.assertHeld()
    }
    const heldLock = lock
    const detection = await detectEnvironment(runtime)
    const versions: { plugin: VersionInfo; spicetify: VersionInfo } = {
      plugin: { installed: detection.opencode.plugin.version, latest: null },
      spicetify: { installed: detection.spicetify.version, latest: null },
    }
    if (!options.offline) {
      // B21: always discover upstream Spicetify metadata in online mode, even
      // on fresh installs where Spicetify is absent. Offline mode skips all
      // registry/GitHub queries. Installed stays from detection so unknown
      // metadata (latest null + error) is distinct from a real match.
      const [plugin, spicetify] = await Promise.all([
        npmLatest(runtime, "opencode-spotify", options.offline, { cancel }),
        githubLatest(runtime, "spicetify/cli", options.offline, { cancel }),
      ])
      versions.plugin.latest = plugin.latest
      versions.plugin.latestBeta = plugin.latestBeta
      versions.plugin.error = plugin.error
      versions.spicetify.latest = spicetify.latest
      versions.spicetify.error = spicetify.error
    }
    // Snapshot detection AFTER the registry queries but BEFORE any mutation.
    // The lock is already held for mutating commands, so no second detection
    // is needed: the first detection is the pre-operation state.
    const ctx: OperationContext = {
      options, runtime, ui, prompt, detection, installerVersion: version, versions, log,
      report: presentation?.report, cancel,
      ...(heldLock ? { guard: async () => { await heldLock.assertHeld() } } : {}),
    }
    const run = async () => {
      if (cancel.requested) return 130
      if (bareMenu) return runTopMenu(ctx)
      return execute(options.command, ctx)
    }
    const code = await run()
    // A real failure/confirmation-required code always wins over cancellation.
    if (code !== 0) return code
    if (cancel.requested) return 130
    return code
  } catch (error) {
    if (error instanceof InstallerLockBusyError) {
      log.err(`Error: ${error.message}`)
      log.err("`status` and `doctor` remain available while another operation runs.")
      return 1
    }
    if (error instanceof InstallerLockLostError) {
      log.err(`Error: ${error.message}`)
      return 1
    }
    // UX-1: failures halt cleanly with an explicit marker, the full
    // unwrapped error (never truncated), and a recovery hint.
    for (const line of formatTopLevelFailure(error, { verbose: options.verbose })) log.err(line)
    return 1
  } finally {
    if (forceTimer) clearTimeout(forceTimer)
    process.removeListener("SIGINT", sigint)
    process.removeListener("SIGTERM", sigterm)
    process.removeListener("exit", onExit)
    prompt.close()
    let childrenSettled = true
    try { childrenSettled = await children.awaitAll(5_000) } catch { /* best effort */ }
    try { await presentation?.close() } catch { /* plain close is a no-op */ }
    // Never release the lock while an owned mutation may still be running:
    // leave it for stale reclaim instead of allowing a second installer in.
    if (childrenSettled) {
      try { await lock?.release() } catch { /* stale lock is reclaimed later */ }
    } else {
      log.err("Warning: an owned child process did not exit; the installer lock was left in place.")
    }
    restoreTerminal(process.stdout, options.json)
  }
}
