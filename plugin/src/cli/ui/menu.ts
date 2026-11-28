// Classic sequential top-level menu (UX-1).
//
// Pure builders for the zero-framework first-run menu. This module never
// touches the terminal itself: `main.ts` prints the returned lines through
// the plain Ui and collects the choice through the plain Prompter, so output
// is strictly sequential line-by-line text with no repaints, no ghost
// frames, and no clipping.
//
// Unified single-product wording: menus and status lines say only
// "OpenCode Spotify". Low-level internals (bridge protocol version,
// loopback port, credential shape) never appear here; they stay inside
// `doctor` / `--verbose`.
import { compareVersions } from "../compat.ts"
import { installerUpdateTarget } from "../update.ts"
import { describePluginUpdate } from "../update-plan.ts"

/** Minimal state the top menu needs; mirrors detection + version lookups. */
export interface TopMenuState {
  installerVersion: string
  windows: boolean
  windowsVersion: string
  arch: string
  node: string
  openCodeVersion: string | null
  pluginInstalled: string | null
  pluginLatest: string | null
  pluginLatestBeta: string | null
  pluginLocal: boolean
  pluginState: "registered" | "absent" | "unknown"
  spicetifyInstalled: string | null
  spicetifyLatest: string | null
}

export interface TopMenuChoice {
  label: string
  value: "install" | "status" | "update" | "repair" | "uninstall" | "exit"
}

export interface TopMenu {
  /** True when an existing registration was detected. */
  existing: boolean
  /** Header lines (exactly two content lines + blanks are added by main). */
  header: [string, string]
  /** One-line environment summary. */
  envSummary: string
  /** Current version/update status lines for the existing-install flow. */
  statusLines: string[]
  choices: TopMenuChoice[]
}

/**
 * True when the user named an explicit command (`setup`, `status`, ...).
 * A bare `npx opencode-spotify` (flags only) has no explicit command and
 * may enter the classic menu. `--` ends flag parsing like `parseArgs`.
 */
export function hasExplicitCommand(argv: string[]): boolean {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === "--") break
    if (!arg.startsWith("-")) return true
  }
  return false
}

/** Effective plugin update target: registry target wins, installer max wins. */
export function topMenuPluginTarget(state: TopMenuState): string | null {
  const info = describePluginUpdate(state.pluginInstalled, state.pluginLatest, state.pluginLatestBeta ?? null)
  const registryTarget = info.target
  const installerTarget = installerUpdateTarget(state.pluginInstalled, state.installerVersion, registryTarget)
  if (installerTarget && (!registryTarget || compareVersions(installerTarget, registryTarget) === 1)) {
    return installerTarget
  }
  return registryTarget
}

/** True when the registry reports a strictly newer stable Spicetify CLI. */
export function topMenuSpicetifyTarget(state: TopMenuState): string | null {
  if (!state.spicetifyInstalled || !state.spicetifyLatest) return null
  return compareVersions(state.spicetifyLatest, state.spicetifyInstalled) === 1 ? state.spicetifyLatest : null
}

function environmentSummary(state: TopMenuState): string {
  const platform = state.windows ? `Windows ${state.windowsVersion} ${state.arch}` : `${state.arch} (non-Windows)`
  const openCode = state.openCodeVersion ?? "not detected"
  return `Environment: ${platform} | Node ${state.node} | OpenCode ${openCode}`
}

/**
 * Build the classic menu. Fresh installs get
 * Install OpenCode Spotify / Check status / Exit; existing installs get the
 * current version/update status plus Update / Repair installation /
 * Uninstall / Exit. An unhealthy or stale install never renders a
 * checkmark: status lines are plain text, never `[OK]`.
 */
export function buildTopMenu(state: TopMenuState): TopMenu {
  const header: [string, string] = [
    `OpenCode Spotify ${state.installerVersion}`,
    state.windows ? "Windows installer" : "Windows-only installer (unsupported platform)",
  ]
  const envSummary = environmentSummary(state)
  if (state.pluginState !== "registered") {
    return {
      existing: false,
      header,
      envSummary,
      statusLines: ["OpenCode Spotify is not installed yet."],
      choices: [
        { label: "Install OpenCode Spotify", value: "install" },
        { label: "Check status", value: "status" },
        { label: "Exit", value: "exit" },
      ],
    }
  }
  const pluginTarget = topMenuPluginTarget(state)
  const spicetifyTarget = topMenuSpicetifyTarget(state)
  const installed = state.pluginInstalled ?? "unknown version"
  const statusLines = state.pluginLocal
    ? [`OpenCode Spotify ${installed} (local development registration; updates never replace it automatically).`]
    : pluginTarget
      ? [`OpenCode Spotify ${installed} (update available: ${pluginTarget}).`]
      : [`OpenCode Spotify ${installed} (up to date).`]
  if (spicetifyTarget) {
    statusLines.push(`Spicetify update available: ${state.spicetifyInstalled ?? "unknown"} -> ${spicetifyTarget}.`)
  }
  return {
    existing: true,
    header,
    envSummary,
    statusLines,
    choices: [
      { label: pluginTarget ? `Update to ${pluginTarget}` : "Update (already up to date)", value: "update" },
      { label: "Repair installation", value: "repair" },
      { label: "Uninstall", value: "uninstall" },
      { label: "Exit", value: "exit" },
    ],
  }
}
