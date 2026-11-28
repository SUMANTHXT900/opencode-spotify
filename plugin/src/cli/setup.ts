import { join } from "node:path"
import { OperationCancelled } from "./cancel.ts"
import type { CancelToken } from "./cancel.ts"
// Agent 1 owns src/cli/marketplace.ts. Import its contract types (do not
// redefine them here); the runtime load in ensureMarketplace() is dynamic
// with a soft-fail fallback so checkouts without that module still run.
// @ts-ignore – resolves once Agent 1's marketplace module lands.
import type * as MarketplaceContract from "./marketplace.ts"
import { detectEnvironment } from "./detect.ts"
import { addGlobalPlugin, listPlugins, neutralCwd, projectPlugins, removeGlobalPlugin, stalePluginSpecs, verifyRegistrationWithRetries } from "./opencode.ts"
import { bridgeOperation } from "./bridge.ts"
import {
  compareVersions,
  isAtLeast,
  MIN_OPENCODE,
  OFFICIAL_INSTALLER_BYTES,
  OFFICIAL_INSTALLER_COMMIT,
  OFFICIAL_INSTALLER_SHA256,
  REVIEWED_SPICETIFY_RELEASES,
} from "./compat.ts"
import { installSpicetify, ensureSpicetifyFirstRun, fullStepFailure, redactSecrets } from "./spicetify-official.ts"
import type { OfficialInstallerDeps, OfficialInstallerOptions } from "./spicetify-official.ts"
import type { SpicetifyRelease } from "./spicetify-release.ts"
import {
  officialInstallPlan,
  renderPlanPreview,
  renderPostManualInstructions,
  runInstallWizard,
} from "./ui/install-wizard.ts"
import type { OfficialInstallerPin } from "./ui/install-wizard.ts"
import { describePluginUpdate, shouldAdvertiseBeta, updateAvailability } from "./update-plan.ts"
import { cancelAwareRuntime, executePlan, formatSeamlessDuration, isSpotifyPluginId, maybeApplyBridge, planExitCode, printSeamlessFinalReport, seamlessStep } from "./plan.ts"
import type { PlanOutcome } from "./plan.ts"
import { runRepair } from "./repair.ts"
import { runUninstall } from "./uninstall.ts"
import { OPERATION_TIMEOUTS, sanitizeDetail } from "./runtime.ts"
import { runUpdate } from "./update.ts"
import type {
  CommandResult,
  Detection,
  OperationContext,
  PlanStep,
  Runtime,
  SpicetifyInfo,
} from "./types.ts"

const OPENCODE_URL = "https://opencode.ai/docs"
const SPOTIFY_URL = "https://www.spotify.com/download/windows/"
const SPICETIFY_DOCS = "https://spicetify.app/docs/getting-started"
/** Published release page used whenever no concrete target can be resolved. */
export const SPICETIFY_RELEASES_PAGE = "https://github.com/spicetify/cli/releases"

/** Short display form of the pinned official installer revision. */
export const SPICETIFY_INSTALL_REVISION = OFFICIAL_INSTALLER_COMMIT.slice(0, 7)
/** Commit-pinned official installer URL (never the mutable main branch). */
export const SPICETIFY_INSTALL_URL = `https://raw.githubusercontent.com/spicetify/cli/${OFFICIAL_INSTALLER_COMMIT}/install.ps1`

/**
 * A release target resolved by the caller (for example F1's release lookup).
 * Declared structurally so setup never depends on a concrete resolver module.
 */
export interface SpicetifyReleaseTarget {
  version?: string | null
  tagName?: string | null
  /** Raw tag on a resolved release (accepts an upstream release object). */
  tag?: string | null
  assetName?: string | null
  assetUrl?: string | null
  digest?: string | null
  /** Structural mirror of a resolved release's asset list (no import needed). */
  assets?: ReadonlyArray<{ name?: string | null; url?: string | null; digest?: string | null }> | null
}

const OFFICIAL_PIN_BASE_EFFECTS: readonly string[] = [
  "Downloads the resolved stable Spicetify CLI release asset for this Windows architecture.",
  "Installs the CLI under %LOCALAPPDATA%\\spicetify and adds that directory to the user PATH.",
  "Removes the Marketplace step from the staged script before it runs.",
]

/** Verification claim is conditional: a digest exists only for reviewed entries. */
const OFFICIAL_PIN_DIGEST_EFFECT =
  "Verifies the installed executable's size and SHA-256 against the reviewed x64 ledger entry, plus its Authenticode signer, exact version, and user PATH before reporting success."
const OFFICIAL_PIN_NO_DIGEST_EFFECT =
  "Verifies the installed executable with an Authenticode signature check (Valid, CN=SignPath Foundation), the exact reported version, and the user PATH before reporting success; provenance is Authenticode + exact version only, with no per-release artifact digest pin."

const OFFICIAL_PIN_NOT_EFFECTS: readonly string[] = [
  "Does not install, launch, restart, or modify Spotify Desktop.",
  "Does not run `spicetify apply`, install themes or extensions, or change Spotify state.",
  "Does not touch OpenCode configuration, the plugin registration, or the bridge extension.",
  "Does not read, create, or rotate bridge credentials.",
  "Does not require administrator rights or edit the system-wide PATH.",
  "Does not install or upgrade through winget, Scoop, or Chocolatey.",
  "The Marketplace installation step is removed from the staged script before execution, so it is never offered or executed; no Marketplace prompt is pre-answered.",
  "Runs the staged, hash-verified script under your current PowerShell execution policy with no override; if policy blocks it, setup falls back to the manual instructions.",
  "Does not execute unpinned content from the mutable main branch.",
  "Move-OldSpicetifyFolder may copy and then permanently delete `%USERPROFILE%\\spicetify-cli` (`~/spicetify-cli`) if that legacy folder exists.",
  "The upstream script stages its download at the fixed path `%TEMP%\\spicetify.zip` and extracts with -Force; a concurrent or pre-existing file at that path can collide.",
]

/** Shown while an existing install could still be detected by the upstream script. */
export const EXISTING_INSTALL_PROMPT_WARNING =
  "If an existing Spicetify installation is present, the upstream script's prompt about it defaults to Yes, which would run `spicetify update`; answer No so the existing copy is left in place."

const ARCH_SCOPE_WARNING =
  "Reviewed per-release executable digests are x64-only; on other architectures provenance is Authenticode + exact version only."

export interface SpicetifyPinOptions {
  /**
   * Host architecture token. When it is not x64, a ledger entry is never
   * claimed as an installed-digest verification.
   */
  arch?: "x64" | "arm64" | "x32" | null
}

/**
 * Wizard pin built from the resolved target. `targetVersion` is display-only;
 * unknown metadata renders the release page, never a fabricated version.
 * Verification wording follows the reviewed ledger: only a reviewed x64
 * release actually verifies the installed binary's size and SHA-256.
 */
export function spicetifyOfficialPin(
  targetVersion: string | null,
  existingInstall = false,
  options: SpicetifyPinOptions = {},
): OfficialInstallerPin {
  const reviewed = targetVersion ? REVIEWED_SPICETIFY_RELEASES[targetVersion] !== undefined : false
  const digestVerified = reviewed && (options.arch === undefined || options.arch === null || options.arch === "x64")
  const nots = [...OFFICIAL_PIN_NOT_EFFECTS]
  if (!digestVerified) nots.push(ARCH_SCOPE_WARNING)
  // The upstream existing-install prompt cannot be ruled out before preflight,
  // so callers pass this while an existing copy is still possible.
  if (existingInstall) nots.push(EXISTING_INSTALL_PROMPT_WARNING)
  return {
    method: "official-installer",
    revision: SPICETIFY_INSTALL_REVISION,
    sha256: OFFICIAL_INSTALLER_SHA256,
    sizeBytes: OFFICIAL_INSTALLER_BYTES,
    targetVersion: targetVersion ? `v${targetVersion}` : "latest stable release",
    url: SPICETIFY_INSTALL_URL,
    effects: [...OFFICIAL_PIN_BASE_EFFECTS, digestVerified ? OFFICIAL_PIN_DIGEST_EFFECT : OFFICIAL_PIN_NO_DIGEST_EFFECT],
    nots,
  }
}

/** Pin template for callers that display the installer without a resolved release. */
export const SPICETIFY_OFFICIAL_PIN: OfficialInstallerPin = spicetifyOfficialPin(null)

/**
 * Fixed, input-free PowerShell probe for the official-installer preflight.
 * Reports the shell version, language mode, elevation state and disk space.
 */
export const SPICETIFY_PREFLIGHT_QUERY = [
  "$ErrorActionPreference = 'Stop'",
  "'PSVERSION=' + $PSVersionTable.PSVersion.ToString()",
  "'LANGUAGEMODE=' + $ExecutionContext.SessionState.LanguageMode",
  "$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())",
  "'ELEVATED=' + $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
  "try { $root = [IO.Path]::GetPathRoot($env:LOCALAPPDATA); $drive = Get-PSDrive -Name $root.Substring(0, 1); 'DRIVE=' + $root.Substring(0, 1); 'FREEMB=' + [Math]::Round($drive.Free / 1MB) } catch { 'DRIVE=unknown'; 'FREEMB=unknown' }",
].join("; ")

/** A strict stable version (no prerelease/build suffix), or null. */
export function stableVersion(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim()
  return /^\d+\.\d+\.\d+$/.test(trimmed) ? trimmed : null
}

function releaseVersion(release?: SpicetifyReleaseTarget | null): string | null {
  const raw = release?.version ?? release?.tagName ?? release?.tag ?? null
  if (!raw) return null
  return stableVersion(String(raw).trim().replace(/^v/i, ""))
}

/**
 * The install/update target setup may talk about: an explicitly resolved
 * release first, then the strictly stable `latest` from the registry lookup.
 * A prerelease or missing tag yields null (never an invented version).
 */
export function resolvedSpicetifyTarget(
  latest: string | null | undefined,
  release?: SpicetifyReleaseTarget | null,
): SpicetifyReleaseTarget | null {
  const version = releaseVersion(release) ?? stableVersion(latest)
  if (!version) return null
  const assetName = release?.assetName?.trim() || null
  const assetUrl = release?.assetUrl?.trim() || null
  const digest = release?.digest?.trim() || null
  const assets = release?.assets?.length ? release.assets : null
  return {
    version,
    ...(assetName ? { assetName } : {}),
    ...(assetUrl ? { assetUrl } : {}),
    ...(digest ? { digest } : {}),
    ...(assets ? { assets } : {}),
  }
}

/**
 * Owner-aware achievable target. Every installed Spicetify copy — including
 * manager-owned (winget/scoop/choco) and unknown-owner copies — updates to
 * the latest stable GitHub release through the pinned official installer
 * (legacy-to-official migration; no second copy, no manager mixing). Only a
 * missing or non-stable `latest` yields no target (never an invented version).
 */
export function achievableSpicetifyTarget(
  _owner: SpicetifyInfo["owner"],
  latest: string | null | undefined,
): string | null {
  return stableVersion(latest)
}

export function manualSpicetifyInstructions(ui: OperationContext["ui"], details?: string | null): void {
  ui.line("  Install Spicetify manually, then re-run setup:")
  ui.line(`   - Official docs: ${SPICETIFY_DOCS}`)
  ui.line(`   - Pinned official installer (revision ${SPICETIFY_INSTALL_REVISION}):`)
  ui.line(`     ${SPICETIFY_INSTALL_URL}`)
  ui.line(`     SHA-256: ${OFFICIAL_INSTALLER_SHA256} (${OFFICIAL_INSTALLER_BYTES} bytes)`)
  const extra = (details ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (const line of extra) ui.line(`   - ${line}`)
  if (!extra.length) {
    ui.line(`   - Target version: not resolved; choose the current stable release at ${SPICETIFY_RELEASES_PAGE}`)
  }
  ui.line("  Only the revision- and hash-pinned script is used; the mutable main-branch installer is never executed.")
}

function refresh(ctx: OperationContext, next: Detection): void {
  ctx.detection = next
}

async function retryPrerequisite(
  ctx: OperationContext,
  present: (detection: Detection) => boolean,
  label: string,
): Promise<boolean> {
  if (ctx.options.nonInteractive) return false
  while (true) {
    const action = await ctx.prompt.choose(`Still waiting for ${label}.`, [
      { label: "Recheck now", value: "recheck" },
      { label: "Exit setup", value: "exit" },
    ])
    if (!action || action === "exit" || ctx.cancel.requested) return false
    refresh(ctx, await detectEnvironment(ctx.runtime))
    if (present(ctx.detection)) return true
    ctx.ui.warn(`${label} was not detected.`)
  }
}

function localAppDataDir(runtime: Runtime): string {
  return runtime.env.LOCALAPPDATA || join(runtime.homedir, "AppData", "Local")
}

/** Display-only architecture token used to name the release asset. */
function officialArchToken(runtime: Runtime): "x64" | "arm64" | "x32" | null {
  const candidates = [
    typeof runtime.env.PROCESSOR_ARCHITECTURE === "string" ? runtime.env.PROCESSOR_ARCHITECTURE : null,
    runtime.arch,
  ]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map((value) => value.trim().toLowerCase())
  for (const candidate of candidates) {
    if (candidate === "x64" || candidate === "amd64" || candidate === "x86_64") return "x64"
    if (candidate === "arm64" || candidate === "aarch64") return "arm64"
    if (candidate === "x32" || candidate === "ia32" || candidate === "x86" || candidate === "386") return "x32"
  }
  return null
}

/**
 * Display details for the resolved target. When the release is unknown the
 * releases page is shown and no version is claimed.
 */
function targetDetails(runtime: Runtime, target: SpicetifyReleaseTarget | null): string {
  if (!target?.version) {
    return [
      `Target version: not resolved (no stable release metadata available)`,
      `Releases: ${SPICETIFY_RELEASES_PAGE}`,
    ].join("\n")
  }
  const arch = officialArchToken(runtime)
  const wanted = arch ? `spicetify-${target.version}-windows-${arch}.zip` : null
  const listed = target.assets?.find((asset) => !!wanted && asset.name === wanted) ?? null
  const name = target.assetName ?? listed?.name?.trim() ?? wanted
  const url = target.assetUrl ?? listed?.url?.trim() ??
    (arch && name ? `https://github.com/spicetify/cli/releases/download/v${target.version}/${name}` : null)
  const digest = target.digest ?? listed?.digest?.trim() ?? null
  const lines = [`Target version: v${target.version}`]
  if (name) lines.push(`Target asset: ${name}`)
  if (url) lines.push(`Asset URL: ${url}`)
  if (digest) lines.push(`Expected digest: ${digest}`)
  if (!name || !url) lines.push(`Releases: ${SPICETIFY_RELEASES_PAGE}`)
  return lines.join("\n")
}

interface PreflightProbe {
  version: string | null
  languageMode: string
  elevated: boolean | null
  freeMb: number | null
  drive: string | null
}

type OfficialPreflight =
  | { ok: true; pwsh: string; arch: string; freeMb: number | null; drive: string | null }
  | { ok: false; reason: string }

function parsePreflightProbe(output: string): PreflightProbe {
  const values = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    const match = line.trim().match(/^([A-Z]+)=(.*)$/)
    if (match) values.set(match[1]!, match[2]!.trim())
  }
  const elevatedRaw = (values.get("ELEVATED") ?? "").toLowerCase()
  const elevated = elevatedRaw === "true" ? true : elevatedRaw === "false" ? false : null
  const freeRaw = values.get("FREEMB") ?? ""
  const freeMb = /^\d+(?:\.\d+)?$/.test(freeRaw) ? Number(freeRaw) : null
  return {
    version: values.get("PSVERSION") ?? null,
    languageMode: values.get("LANGUAGEMODE") ?? "",
    elevated,
    freeMb,
    drive: values.get("DRIVE") ?? null,
  }
}

/**
 * Fail-closed preflight for the official installer: Windows, known arch, no
 * existing install, PowerShell >= 5.1, not elevated, FullLanguage, and a disk
 * space note. Never mutates the system.
 */
async function preflightOfficialInstall(ctx: OperationContext): Promise<OfficialPreflight> {
  const { ui, runtime } = ctx
  if (runtime.platform !== "win32" || !ctx.detection.windows) {
    return { ok: false, reason: "The official Spicetify installer is supported on Windows only." }
  }
  const processorArch = typeof runtime.env.PROCESSOR_ARCHITECTURE === "string"
    ? runtime.env.PROCESSOR_ARCHITECTURE
    : undefined
  const arch = officialArchToken(runtime)
  if (!arch) {
    return {
      ok: false,
      reason: "Unknown CPU architecture; refusing to guess the release asset. Use --spicetify=manual.",
    }
  }
  // Seamless: the preflight dump lives behind --verbose. Verification still runs.
  if (ctx.options.verbose) {
    ui.kv("Architecture", `${arch} (runtime ${runtime.arch}${processorArch ? `; PROCESSOR_ARCHITECTURE=${processorArch}` : ""})`)
  }

  const existing = await runtime.which("spicetify").catch(() => undefined)
  if (existing) {
    return {
      ok: false,
      reason: `Spicetify is already available at ${existing}; it is reused rather than overwritten. Re-run detection or use --spicetify=manual.`,
    }
  }
  const localExe = join(localAppDataDir(runtime), "spicetify", "spicetify.exe")
  try {
    if (runtime.exists(localExe) && runtime.isFile(localExe)) {
      return {
        ok: false,
        reason: `An existing Spicetify binary was found at ${localExe}; refusing to overwrite or duplicate it. Update it manually or remove it first.`,
      }
    }
  } catch {
    return { ok: false, reason: "Could not check for an existing Spicetify installation; refusing to continue." }
  }

  const pwsh = ctx.detection.pwsh ?? await runtime.which("pwsh").catch(() => undefined)
  if (!pwsh) {
    return { ok: false, reason: "PowerShell (pwsh) was not found. Install PowerShell 7, or use --spicetify=manual." }
  }

  let probe: CommandResult
  try {
    probe = await runtime.run(
      pwsh,
      ["-NoProfile", "-NonInteractive", "-Command", SPICETIFY_PREFLIGHT_QUERY],
      { timeoutMs: OPERATION_TIMEOUTS.inspection },
    )
  } catch (error) {
    return {
      ok: false,
      reason: `PowerShell preflight failed: ${sanitizeDetail(error instanceof Error ? error.message : "unknown error")}`,
    }
  }
  if (probe.code !== 0) {
    return {
      ok: false,
      reason: `PowerShell preflight failed${probe.error ? `: ${sanitizeDetail(probe.error)}` : "."} Manual installation is recommended.`,
    }
  }
  const parsed = parsePreflightProbe(probe.stdout)
  if (!parsed.version) {
    return { ok: false, reason: "Could not determine the PowerShell version; refusing to run the official installer." }
  }
  if (isAtLeast(parsed.version, "5.1.0") !== true) {
    return {
      ok: false,
      reason: `PowerShell ${parsed.version} is older than 5.1; the official installer requires 5.1 or newer.`,
    }
  }
  if (parsed.elevated === null) {
    return { ok: false, reason: "Could not determine whether setup is elevated; refusing to run the official installer." }
  }
  if (parsed.elevated) {
    return {
      ok: false,
      reason: "Setup is running as administrator. Re-run it as your normal user; the official installer must not run elevated.",
    }
  }
  if (!parsed.languageMode) {
    return { ok: false, reason: "Could not determine the PowerShell language mode; refusing to run the official installer." }
  }
  if (parsed.languageMode.toLowerCase() !== "fulllanguage") {
    return {
      ok: false,
      reason: `PowerShell is in ${parsed.languageMode} mode. The official installer requires FullLanguage; use --spicetify=manual instead.`,
    }
  }
  if (ctx.options.verbose) {
    ui.kv("PowerShell", `${parsed.version} (${parsed.languageMode}, not elevated)`)
    if (parsed.freeMb === null) {
      ui.line("  Disk space: could not be determined; ensure at least 100 MB is free on the %LOCALAPPDATA% drive.")
    } else if (parsed.freeMb < 100) {
      ui.warn(`Only ${parsed.freeMb} MB is free on ${parsed.drive ?? "the install drive"}; the official installer needs roughly 100 MB.`)
    } else {
      ui.line(`  Disk space: ${parsed.freeMb} MB free on ${parsed.drive ?? "the install drive"} (about 100 MB needed).`)
    }
  } else if (parsed.freeMb !== null && parsed.freeMb < 100) {
    ui.warn(`Only ${parsed.freeMb} MB is free on ${parsed.drive ?? "the install drive"}; the official installer needs roughly 100 MB.`)
  }
  return { ok: true, pwsh, arch, freeMb: parsed.freeMb, drive: parsed.drive }
}

function installRunDetail(error: string | undefined): string | undefined {
  // ISS-1: never truncate the failure. Secrets are still redacted, but the
  // full message reaches the wizard detail and the manual fallback.
  return error ? redactSecrets(error) : undefined
}

function isCancelledResult(result: CommandResult): boolean {
  return result.cancelled === true || result.code === 130 || /E_CANCELLED/i.test(result.error ?? "")
}

/**
 * A cancelled plan step must surface as cancellation (130), never as a generic
 * failure. Real failures intentionally keep their own message/code.
 */
function cancelledStepError(stepId: string, message: string): OperationCancelled {
  return new OperationCancelled(stepId, message)
}

/**
 * Truthful cancellation summary. It is derived only from the plan outcome, so
 * a cancelled run can never claim a step finished that was skipped.
 */
function reportCancelledPlan(ctx: OperationContext, outcome: PlanOutcome): void {
  const completed = outcome.completed.length ? outcome.completed.join(", ") : "none"
  const skipped = outcome.skipped.length ? outcome.skipped.join(", ") : "none"
  ctx.ui.line(`  Completed steps: ${completed}`)
  ctx.ui.line(`  Not run: ${skipped}`)
}

/** Test seam: lets callers substitute the installer adapter (no network). */
export interface EnsureSpicetifyDeps extends OfficialInstallerDeps {
  installOfficial?: (
    runtime: Runtime,
    info: SpicetifyInfo,
    options: OfficialInstallerOptions,
  ) => Promise<CommandResult>
  /**
   * Marketplace seams (Agent 1 owns the real module). When omitted the
   * dynamic `import("./marketplace.ts")` contract is used; when the module
   * is absent ensureMarketplace() warns and continues.
   */
  inspectMarketplace?: (
    runtime: Runtime,
    spicetify: SpicetifyInfo,
  ) => Promise<{ installed: boolean; registered: boolean }> | { installed: boolean; registered: boolean }
  installMarketplace?: (
    runtime: Runtime,
    spicetify: SpicetifyInfo,
    options?: { dryRun?: boolean; offline?: boolean; cancel?: CancelToken },
  ) => Promise<{ status: "already-installed" | "installed" | "dry-run" | "skipped-offline" | "failed"; error?: string; guidance?: string }>
    | { status: "already-installed" | "installed" | "dry-run" | "skipped-offline" | "failed"; error?: string; guidance?: string }
}

/**
 * Ensure the Spicetify Marketplace is present (installed by default; opt out
 * with `marketplace: false` / `--no-marketplace`). Soft-fail isolation:
 * inspection/install failures warn and continue — they never fail setup.
 * `dryRun`/`offline` flow through to installMarketplace.
 *
 * Root-cause note for the clean-slate silent skip: the previous version was
 * silent on success (no progress, no [OK]) and the final summary never
 * mentioned Marketplace, so a fresh install looked like it never ran. This
 * version prints one progress line, one [OK]/[!!] outcome, and returns a
 * display status for the final report. It must run before `spicetify apply`
 * so Spotify actually loads it.
 */
export type MarketplaceEnsureStatus =
  | "installed"
  | "already installed"
  | "skipped (--no-marketplace)"
  | "skipped"
  | "failed (non-fatal)"
  | "dry-run"

export async function ensureMarketplace(
  ctx: OperationContext,
  deps: Pick<EnsureSpicetifyDeps, "inspectMarketplace" | "installMarketplace"> = {},
): Promise<{ installed: boolean; status: MarketplaceEnsureStatus }> {
  if (ctx.options.marketplace === false) return { installed: false, status: "skipped (--no-marketplace)" }
  if (ctx.cancel.requested) return { installed: false, status: "skipped" }
  const runtime = cancelAwareRuntime(ctx.runtime, ctx.cancel)
  // Re-read detection when Spicetify was freshly installed in this same run:
  // ctx.detection may predate the install, so a stale `available: false`
  // must not silently skip Marketplace. The caller refreshes detection after
  // the install; when still unavailable we report (not silently skip).
  const spicetify = ctx.detection.spicetify
  if (!spicetify.available) {
    if (ctx.options.verbose) ctx.ui.warn("Marketplace skipped: Spicetify is not detected yet.")
    return { installed: false, status: "skipped" }
  }
  try {
    const inspect = deps.inspectMarketplace ?? (await loadMarketplace())?.inspectMarketplace
    if (inspect) {
      try {
        const state = await inspect(runtime, spicetify)
        if (state && (state as { installed?: boolean }).installed === true &&
          (state as { registered?: boolean }).registered === true) {
          if (ctx.options.verbose) ctx.ui.line("  Spicetify Marketplace already installed.")
          return { installed: false, status: "already installed" }
        }
      } catch (error) {
        ctx.ui.warn(`Marketplace inspection failed; continuing without it. Detail: ${sanitizeDetail(error instanceof Error ? error.message : "unknown error")}`)
        return { installed: false, status: "failed (non-fatal)" }
      }
    }
    const install = deps.installMarketplace ?? (await loadMarketplace())?.installMarketplace
    if (!install) {
      ctx.ui.warn("Spicetify Marketplace is not installed (marketplace module unavailable); continuing without it. Re-run setup without --no-marketplace once the marketplace module is available.")
      return { installed: false, status: "failed (non-fatal)" }
    }
    if (!ctx.options.dryRun) ctx.ui.line("  Installing Spicetify Marketplace...")
    let result: { status: string; error?: string; guidance?: string }
    try {
      result = await install(runtime, spicetify, {
        dryRun: ctx.options.dryRun,
        offline: ctx.options.offline,
        cancel: ctx.cancel,
      })
    } catch (error) {
      // Full error.cause chain: installMarketplace already includes cause, and
      // sanitizeDetail preserves it; never collapse to "fetch failed".
      ctx.ui.warn(`Marketplace installation failed; continuing without it. Detail: ${sanitizeDetail(error instanceof Error ? error.message : "unknown error")}`)
      return { installed: false, status: "failed (non-fatal)" }
    }
    if (result.status === "failed") {
      const detail = result.error ? ` Detail: ${sanitizeDetail(result.error)}` : ""
      const guidance = result.guidance ? ` ${result.guidance}` : ""
      ctx.ui.warn(`Marketplace installation failed; continuing without it.${detail}${guidance}`)
      return { installed: false, status: "failed (non-fatal)" }
    }
    if (result.status === "dry-run") return { installed: false, status: "dry-run" }
    if (result.status === "skipped-offline") {
      const detail = result.error ? ` Detail: ${sanitizeDetail(result.error)}` : ""
      const guidance = result.guidance ? ` ${result.guidance}` : ""
      ctx.ui.warn(`Marketplace skipped (offline).${detail}${guidance}`)
      return { installed: false, status: "skipped" }
    }
    if (result.status === "already-installed") return { installed: false, status: "already installed" }
    if (result.status === "installed") {
      ctx.ui.success("Spicetify Marketplace installed.")
      return { installed: true, status: "installed" }
    }
    return { installed: result.status === "installed", status: "skipped" }
  } catch (error) {
    ctx.ui.warn(`Marketplace setup was skipped; continuing. Detail: ${sanitizeDetail(error instanceof Error ? error.message : "unknown error")}`)
    return { installed: false, status: "failed (non-fatal)" }
  }
}

async function loadMarketplace(): Promise<{
  inspectMarketplace?: EnsureSpicetifyDeps["inspectMarketplace"]
  installMarketplace?: EnsureSpicetifyDeps["installMarketplace"]
} | null> {
  try {
    // @ts-ignore – Agent 1 owns marketplace.ts; resolves once that module lands.
    const mod = await import("./marketplace.ts") as {
      inspectMarketplace?: EnsureSpicetifyDeps["inspectMarketplace"]
      installMarketplace?: EnsureSpicetifyDeps["installMarketplace"]
    }
    if (!mod || (typeof mod.inspectMarketplace !== "function" && typeof mod.installMarketplace !== "function")) return null
    return mod
  } catch {
    return null
  }
}

export type EnsureSpicetifyStatus = "ready" | "declined" | "failed" | "confirmation-required" | "cancelled"

export async function ensureSpicetify(
  ctx: OperationContext,
  deps: EnsureSpicetifyDeps = {},
  release?: SpicetifyRelease | null,
): Promise<EnsureSpicetifyStatus> {
  if (ctx.detection.spicetify.available) return "ready"
  const { ui, options, runtime } = ctx
  if (ctx.cancel.requested) return "cancelled"
  const target = resolvedSpicetifyTarget(ctx.versions.spicetify.latest, release ?? null)
  // The upstream existing-install prompt cannot be ruled out before preflight,
  // so the warning must reach the single approval screen instead of being
  // dropped. Verification wording follows the reviewed digest ledger.
  // `available` reflects current detection: no existing copy means no warning.
  const pin = spicetifyOfficialPin(target?.version ?? null, ctx.detection.spicetify.available, { arch: officialArchToken(runtime) })
  // Single-output progress: reporter when attached, else the legacy two-space
  // Ui line. Callers must not also ui.line the same message (no `spicetify:` duplicates).
  const progress = (message: string): void => {
    try {
      if (ctx.report && typeof ctx.report.progress === "function") {
        ctx.report.progress("spicetify", message)
        return
      }
    } catch {
      // Presentation failures are non-fatal; fall through to the Ui line.
    }
    ui.line(`  ${message}`)
  }
  const manualDetails = (): string => targetDetails(runtime, target)
  const handleManual = async (): Promise<EnsureSpicetifyStatus> => {
    manualSpicetifyInstructions(ui, manualDetails())
    renderPostManualInstructions(ui)
    if (options.nonInteractive) {
      ui.error("Manual installation was requested in noninteractive mode; Spicetify is still missing.")
      return "failed"
    }
    if (ctx.cancel.requested) return "cancelled"
    const ready = await retryPrerequisite(ctx, (detection) => detection.spicetify.available, "Spicetify")
    if (ctx.cancel.requested) return "cancelled"
    return ready ? "ready" : "declined"
  }

  ui.section("Spicetify is required")
  ui.line("  Spicetify is the supported integration layer for Spotify Desktop.")
  // Seamless: `ask` auto-runs the pinned official installer with zero
  // sub-menu and zero [y/N]. Explicit `--spicetify=manual|skip` still opts out.
  let mode = options.spicetify === "ask" ? "auto" : options.spicetify
  const selectionRendered = true
  if (mode === "skip") {
    ui.line("  Exited without installing Spicetify or changing anything.")
    return "declined"
  }
  if (mode === "manual") return handleManual()

  // Automatic path: official installer only, fresh installs only.
  if (options.dryRun) {
    renderPlanPreview(ui, officialInstallPlan(pin), "Official Spicetify installation plan (dry-run)")
    ui.line("  No files, PATH entries, or Spotify state were changed.")
    return "declined"
  }
  if (options.offline) {
    ui.error("Offline mode: the pinned official Spicetify installer cannot be downloaded or verified.")
    manualSpicetifyInstructions(ui, manualDetails())
    return "failed"
  }
  if (ctx.cancel.requested) return "cancelled"

  // Preflight always runs (interactive and noninteractive); the 40-line
  // Architecture/PowerShell/disk dump lives behind --verbose.
  progress("Running preflight checks")
  if (options.verbose) ui.section("Official Spicetify installer preflight")
  const preflight = await preflightOfficialInstall(ctx)
  if (ctx.cancel.requested) return "cancelled"
  if (!preflight.ok) {
    ui.error(preflight.reason)
    manualSpicetifyInstructions(ui, manualDetails())
    return "failed"
  }

  const suspend = ui.suspend
  const resume = ui.resume
  const approvedTarget = target?.version ?? null
  const install: NonNullable<EnsureSpicetifyDeps["installOfficial"]> = deps.installOfficial ?? installSpicetify
  let installerCancelled = false
  const wizard = await runInstallWizard({
    ui,
    prompt: ctx.prompt,
    latestVersion: () => target?.version ?? null,
    installedVersion: ctx.detection.spicetify.version,
    method: "official",
    dryRun: false,
    nonInteractive: false,
    verbose: options.verbose,
    pin,
    selectionRendered,
    // Seamless: zero sub-menu, zero [y/N]. SHA-256 + Authenticode stay enforced.
    autoApprove: true,
    installOfficial: async () => {
      if (ctx.cancel.requested) {
        installerCancelled = true
        return { code: 130, version: null, detail: "Cancelled by the user." }
      }
      progress("Running the official installer")
      const { installOfficial: _override, ...installerDeps } = deps
      const installerOptions: OfficialInstallerOptions = {
        ...installerDeps,
        offline: options.offline,
        nonInteractive: false,
        interactive: true,
        // Seamless auto-approval: the verified pinned installer runs directly.
        approve: async () => true,
        log: {
          out: options.verbose ? (line: string) => ui.line(`  ${line}`) : () => {},
          err: (line: string) => ctx.log.err(line),
        },
        // Single output: reporter when attached, else one Ui line (no duplicates).
        onProgress: (line) => {
          progress(line)
        },
        cancel: ctx.cancel,
        ...(release ? { release } : {}),
        ...(suspend ? { beforeInteractive: async () => { await suspend() } } : {}),
        ...(resume ? { afterInteractive: async () => { await resume() } } : {}),
      }
      const result = await install(runtime, ctx.detection.spicetify, installerOptions)
      if (result.code === 0) {
        for (const line of result.stdout.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (trimmed) ui.line(`  ${trimmed}`)
        }
      }
      if (isCancelledResult(result)) {
        installerCancelled = true
        return { code: 130, version: null, detail: "Cancelled by the user." }
      }
      return {
        code: result.code,
        version: result.code === 0 ? approvedTarget : null,
        detail: installRunDetail(result.error),
        stderr: result.stderr,
      }
    },
  })

  // A real installer failure or a required confirmation is never masked by a
  // cancellation request that raced it. Only a cancelled installer (or a
  // cancellation-typed failure detail) is classified as cancellation here.
  if (installerCancelled || /E_CANCELLED|cancelled by the user/i.test(wizard.detail ?? "")) {
    return "cancelled"
  }

  switch (wizard.status) {
    case "installed": {
      progress("Verifying the installation")
      refresh(ctx, await detectEnvironment(runtime))
      if (ctx.cancel.requested) return "cancelled"
      ui.line("  Spicetify's PATH entry applies to new terminals; reopen your terminal before running `spicetify` directly.")
      if (!ctx.detection.spicetify.available) {
        ui.warn("Spicetify was installed and the executable verified, but it is not visible in this process yet; a new terminal may be required for PATH changes.")
        const ready = await retryPrerequisite(ctx, (detection) => detection.spicetify.available, "Spicetify")
        if (ctx.cancel.requested) return "cancelled"
        return ready ? "ready" : "failed"
      }
      const installed = ctx.detection.spicetify.version
      ui.success(installed ? `Spicetify ${installed} detected.` : "Spicetify detected.")
      if (installed && approvedTarget && compareVersions(installed, approvedTarget) !== 0) {
        ui.warn(`Detected Spicetify ${installed}, which differs from the approved target ${approvedTarget}. Verify the release you intended to install.`)
      }
      progress("Spicetify installation verified")
      return "ready"
    }
    case "manual": {
      ui.bullet(`Target: ${manualDetails().replace(/\n/g, " | ")}`)
      if (options.nonInteractive) return "failed"
      const ready = await retryPrerequisite(ctx, (detection) => detection.spicetify.available, "Spicetify")
      if (ctx.cancel.requested) return "cancelled"
      return ready ? "ready" : "declined"
    }
    case "confirmation-required":
      return "confirmation-required"
    case "failed":
      manualSpicetifyInstructions(ui, manualDetails())
      return "failed"
    case "cancelled":
    case "declined":
    case "dry-run":
      // A consent prompt cancelled by the user is cancellation; a plain
      // decline stays a deliberate no-op.
      return ctx.cancel.requested ? "cancelled" : "declined"
  }
}

function registrationStep(ctx: OperationContext, spec: string | null): PlanStep {
  const target = spec ?? (ctx.options.packageSpec ?? `opencode-spotify@${ctx.installerVersion}`)
  return {
    id: "register-global-plugin",
    description: `Install OpenCode Spotify plugin ${target} (global registration)`,
    mutates: true,
    run: async () => {
      ctx.ui.line(`  Running: opencode plugin add ${target} (up to 90s; progress shown after completion)`)
      const runtime = cancelAwareRuntime(ctx.runtime, ctx.cancel)
      // Drop stale duplicate specs first: duplicates keep `plugin list`
      // pinned to the old version while the re-add is a no-op
      // ("already configured"). Best-effort; the add below still verifies.
      try {
        for (const stale of stalePluginSpecs(await listPlugins(runtime, neutralCwd(runtime)), target)) {
          if (ctx.cancel.requested) throw cancelledStepError("register-global-plugin", "Global plugin registration was cancelled")
          const removed = await removeGlobalPlugin(runtime, stale).catch(() => undefined)
          if (!removed) {
            ctx.ui.warn(`Could not remove stale registration ${stale}; continuing.`)
            continue
          }
          if (removed.cancelled) throw cancelledStepError("register-global-plugin", "Global plugin registration was cancelled")
          if (removed.code !== 0) {
            ctx.ui.warn(`Could not remove stale registration ${stale}; continuing. Detail: ${removed.error ?? "unknown error"}`)
          }
        }
      } catch (error) {
        if (error instanceof OperationCancelled) throw error
        ctx.ui.warn(`Stale registration cleanup was skipped; continuing. Detail: ${error instanceof Error ? error.message : "unknown error"}`)
      }
      const result = await addGlobalPlugin(runtime, target, { log: (line) => ctx.ui.line(`  ${line}`) })
      // A cancelled mutation is not a failure: reconcile/rollback is skipped.
      if (isCancelledResult(result)) {
        throw cancelledStepError("register-global-plugin", "Global plugin registration was cancelled")
      }
      if (result.code === 0) return
      // ISS-1: print the full unwrapped error now. The plan runner only
      // repeats a truncated summary afterwards; the complete detail (exit
      // code, full streams, path, hint) must already be on screen.
      const fail = (message: string): never => {
        ctx.ui.error(message)
        throw new Error(message)
      }
      // ISS-4: a failed or timed-out mutation may have completed server-side.
      // Verify with bounded retries (plus the global config fallback) before
      // deciding success/failure, and surface the real list error. A real add
      // failure always wins over a concurrent cancellation request, so the
      // verification runs without the token: the observed state decides.
      const reconciled = await verifyRegistrationWithRetries(runtime, { expectedId: target })
      if (reconciled.state === "registered") {
        const detail = result.timedOut
          ? `the registration command timed out but ${reconciled.match?.version ?? reconciled.configSpec ?? "the plugin"} is now listed; treating as recovered`
          : `the registration command reported failure but the plugin is now listed; treating as recovered`
        ctx.ui.warn(`${detail}. Detail: ${result.error ?? "unknown error"}`)
        return
      }
      if (reconciled.state === "unknown") {
        fail(fullStepFailure({
          step: "opencode plugin add failed",
          file: "opencode",
          args: ["plugin", "add", target],
          result,
          hint: `Verification also failed (${reconciled.detail ?? "plugin list did not complete"}); state is unknown, not proven absent. Rerun \`npx opencode-spotify doctor\`; no blind retry was attempted.`,
        }))
      }
      fail(fullStepFailure({
        step: result.timedOut
          ? "opencode plugin add timed out and the plugin is still absent"
          : "opencode plugin add failed",
        file: "opencode",
        args: ["plugin", "add", target],
        result,
        hint: "Rerun setup to retry (no blind retry was attempted). Run `npx opencode-spotify doctor` for details.",
      }))
    },
  }
}

function bridgeStep(ctx: OperationContext, operation: "install" | "repair"): PlanStep {
  return {
    id: `bridge-${operation}`,
    description: `${operation === "install" ? "Provision" : "Repair"} Spotify integration (bridge extension; existing setup kept)`,
    mutates: true,
    run: async () => {
      const result = await bridgeOperation(cancelAwareRuntime(ctx.runtime, ctx.cancel), operation, {
        spicetifyPath: ctx.detection.spicetify.path,
        dryRun: false,
        yes: true,
      })
      if (isCancelledResult(result)) {
        throw cancelledStepError(`bridge-${operation}`, `Bridge ${operation} was cancelled`)
      }
      if (result.code !== 0) {
        // ISS-1: print the full unwrapped error now; the plan runner only
        // repeats a truncated summary afterwards.
        const failure = result.error ?? `Bridge ${operation} failed`
        ctx.ui.error(failure)
        throw new Error(failure)
      }
    },
  }
}

/** Plugin display that never says "unknown (current)". */
export function pluginUpdateLine(
  installed: string | null,
  info: ReturnType<typeof describePluginUpdate>,
): string {
  const current = installed ?? "unknown"
  if (info.target) return `${current} -> ${info.target}`
  switch (info.status) {
    case "current": {
      // ISS-5: only advertise a beta when SemVer proves it is newer than the
      // installed version. An older beta (0.6.0-beta.4 < 0.6.0) is never shown
      // as available to a stable install.
      const betaNote = info.beta && shouldAdvertiseBeta(installed, info.beta) ? `; beta ${info.beta} available` : ""
      return `${current} (current${betaNote})`
    }
    case "registry-older":
      return `${current} (registry tag is older; kept)`
    case "not-installed":
      return "not registered"
    default:
      return `${current} (latest unknown)`
  }
}

/** Spicetify display that distinguishes not-installed / latest-unknown / current. */
export function spicetifyUpdateLine(
  info: SpicetifyInfo,
  target: string | null,
  status: "current" | "outdated" | "unknown" | "downgrade",
): string {
  if (!info.available) return "not installed"
  const installed = info.version ?? "version unknown"
  if (status === "outdated" && target) return `${installed} -> ${target}`
  if (status === "current") return `${installed} (current)`
  if (status === "downgrade" && target) return `${installed} (installed is newer than ${target})`
  return `${installed} (latest unknown)`
}

function printPrerequisiteSummary(ctx: OperationContext): void {
  // B06: compact, useful summary. No secrets, no verbosity, no slowness.
  // B23: channel-aware via describePluginUpdate — never advertise an older
  // registry tag as an update; never mislabel a prerelease as stable. Fresh
  // installs register the installer/package version, so no update is shown.
  // Default is a crisp 3-line summary; --verbose restores the full table.
  const d = ctx.detection
  const verbose = ctx.options.verbose === true
  ctx.ui.section("Environment")
  if (!verbose) {
    ctx.ui.kv("System", d.windows ? `${d.windowsVersion} ${d.arch} | Node ${d.node}` : "unsupported (no changes will be made)")
    const pluginSummary = d.opencode.plugin.state === "unknown"
      ? "unknown (inspection failed)"
      : d.opencode.plugin.registered
        ? `${d.opencode.plugin.version ?? "unknown"}${d.opencode.plugin.local ? " (local)" : ""}`
        : "not registered"
    ctx.ui.kv(
      "Stack",
      `OpenCode ${d.opencode.available ? `${d.opencode.version ?? "version unknown"} (${d.compatibility.opencode})` : "not found"} + Plugin ${pluginSummary}`,
    )
    ctx.ui.kv(
      "Services",
      `Spotify ${d.spotify.installed ? (d.spotify.store ? "store" : "desktop") : "missing"} | Spicetify ${d.spicetify.available ? `${d.spicetify.version ?? "version unknown"} (${d.spicetify.owner})` : "missing"} | Bridge ${d.compatibility.bridge}`,
    )
    return
  }
  ctx.ui.kv("Windows", d.windows ? `${d.windowsVersion} ${d.arch}` : "unsupported (no changes will be made)")
  ctx.ui.kv("Node.js", d.node)
  ctx.ui.kv("OpenCode", d.opencode.available ? `${d.opencode.version ?? "version unknown"} (${d.compatibility.opencode})` : "not found")
  ctx.ui.kv("Spotify", d.spotify.installed ? (d.spotify.store ? "Store build detected" : "desktop detected") : "not detected")
  ctx.ui.kv("Spicetify", d.spicetify.available ? `${d.spicetify.version ?? "version unknown"} (${d.spicetify.owner})` : "not installed")
  const pluginSummary = d.opencode.plugin.state === "unknown"
    ? "unknown (inspection failed)"
    : d.opencode.plugin.registered
      ? `${d.opencode.plugin.version ?? "unknown"}${d.opencode.plugin.local ? " (local)" : ""}`
      : "not registered"
  ctx.ui.kv("Plugin", pluginSummary)
  ctx.ui.kv("Bridge", d.compatibility.bridge)
  const pluginInfo = describePluginUpdate(
    d.opencode.plugin.version,
    ctx.versions.plugin.latest,
    ctx.versions.plugin.latestBeta ?? null,
  )
  const spicetifyTarget = achievableSpicetifyTarget(d.spicetify.owner, ctx.versions.spicetify.latest)
  const spicetifyStatus = updateAvailability({
    pluginInstalled: d.opencode.plugin.version,
    pluginLatest: ctx.versions.plugin.latest,
    spicetifyInstalled: d.spicetify.version,
    spicetifyLatest: spicetifyTarget,
  }).spicetify
  if (pluginInfo.status === "update-available" && pluginInfo.target) {
    ctx.ui.kv("Update", `plugin ${pluginInfo.target} available`)
  } else if (spicetifyStatus === "outdated" && spicetifyTarget) {
    ctx.ui.kv("Update", `Spicetify ${spicetifyTarget} available`)
  }
}

/** Final bridge state; "current" means no bridge work or apply was needed. */
type FinalBridgeState = "applied" | "pending" | "current"

function printFinal(ctx: OperationContext, bridge: FinalBridgeState): void {
  ctx.ui.section("Setup summary")
  ctx.ui.kv("Global plugin", ctx.options.packageSpec ?? `opencode-spotify@${ctx.installerVersion}`)
  ctx.ui.kv(
    "Bridge",
    bridge === "applied"
      ? "prepared and applied"
      : bridge === "current"
        ? "already active; no apply needed"
        : "prepared; apply pending",
  )
  ctx.ui.kv("Playback", "not verified by the installer")
  ctx.ui.line("")
  if (bridge === "pending") {
    ctx.ui.warn("Spicetify apply is still pending. Run `spicetify apply` yourself, or re-run setup with --apply.")
  }
  ctx.ui.bullet("Restart running OpenCode processes (or run `opencode service restart`).")
  ctx.ui.bullet("Start Spotify Desktop, then open OpenCode in any project and wait for `Spotify ● Connected`.")
  ctx.ui.bullet("Connection and playback are confirmed only in the running TUI, not by file installation.")
}

async function maintenance(ctx: OperationContext, deps: EnsureSpicetifyDeps = {}): Promise<number> {
  const { ui, detection } = ctx
  ui.section("Existing installation detected")
  const plugin = ctx.versions.plugin
  const spicetify = ctx.versions.spicetify
  // B23: single source of truth for channel-aware comparison.
  const pluginInfo = describePluginUpdate(
    detection.opencode.plugin.version,
    plugin.latest,
    plugin.latestBeta ?? null,
  )
  const pluginOutdated = pluginInfo.status === "update-available"
  // Official-installer-only: every installed copy (script, winget, scoop,
  // choco, unknown) can update to the latest stable GitHub release through
  // the pinned official installer (legacy-to-official migration). Only a
  // missing/non-stable `latest` yields no target.
  const spicetifyTarget = achievableSpicetifyTarget(detection.spicetify.owner, spicetify.latest)
  const spicetifyState = updateAvailability({
    pluginInstalled: detection.opencode.plugin.version,
    pluginLatest: plugin.latest,
    spicetifyInstalled: detection.spicetify.version,
    spicetifyLatest: spicetifyTarget,
  }).spicetify
  const spicetifyOutdated = spicetifyState === "outdated" && !!spicetifyTarget
  ui.kv("OpenCode Spotify", pluginUpdateLine(detection.opencode.plugin.version, pluginInfo))
  ui.kv("Spicetify", spicetifyUpdateLine(detection.spicetify, spicetifyTarget, spicetifyState))
  ui.kv("Bridge", detection.compatibility.bridge)
  if (detection.opencode.plugin.local) {
    ui.warn("The registered plugin is a local development path. Updates never replace it without an explicit choice.")
  }
  const everythingCurrent = pluginInfo.status === "current" &&
    spicetifyState === "current" &&
    detection.bridge.registration === "current"
  if (everythingCurrent) {
    ui.success("Everything detected is current.")
  }
  if (ctx.options.nonInteractive) {
    ui.line("  Noninteractive maintenance mode makes no changes. Run `npx opencode-spotify update`, `npx opencode-spotify repair`, or `npx opencode-spotify uninstall` explicitly.")
    return 0
  }
  const choices: { label: string; value: string }[] = []
  // Single update flow: one entry, auto-selected first whenever anything is
  // outdated. No both/plugin-only/spicetify-only clutter; the handler maps it
  // to the achievable backend target.
  const updateKind = pluginOutdated && spicetifyOutdated ? "both" : pluginOutdated ? "plugin" : spicetifyOutdated ? "spicetify" : null
  if (updateKind) {
    const parts: string[] = []
    if (pluginOutdated && pluginInfo.target) parts.push(`plugin ${detection.opencode.plugin.version ?? "unknown"} -> ${pluginInfo.target}`)
    if (spicetifyOutdated && spicetifyTarget) parts.push(`Spicetify ${detection.spicetify.version ?? "unknown"} -> ${spicetifyTarget}`)
    const detail = parts.length ? ` (${parts.join(", ")})` : ""
    choices.push({ label: `Update to latest${detail}`, value: "update" })
  }
  if (detection.opencode.plugin.local) choices.push({ label: "Switch this global registration to the published package", value: "switch" })
  // Repair is always available (including for a local registration); uninstall
  // runs in-process with this same context, so no second installer lock is taken.
  choices.push({ label: "Repair installation", value: "repair" })
  if (detection.opencode.plugin.registered) choices.push({ label: "Uninstall", value: "uninstall" })
  choices.push({ label: "Exit", value: "exit" })
  const choice = await ctx.prompt.choose("What would you like to do?", choices)
  if (ctx.cancel.requested) return 130
  if (!choice || choice === "exit") return 0
  if (choice === "uninstall") return runUninstall(ctx)
  if (choice === "repair") return runRepair(ctx)
  if (choice === "switch") {
    const spec = detection.opencode.plugin.spec
    const steps: PlanStep[] = []
    if (spec) {
      steps.push({ id: "remove-local", description: `Remove the local development registration ${spec}`, mutates: true,
        run: async () => {
          const result = await removeGlobalPlugin(cancelAwareRuntime(ctx.runtime, ctx.cancel), spec)
          if (isCancelledResult(result)) {
            throw cancelledStepError("remove-local", "Removing the local registration was cancelled")
          }
          if (result.code !== 0) throw new Error(result.error ?? "opencode plugin remove failed")
        } })
    }
    steps.push(registrationStep(ctx, null))
    if (detection.bridge.registration !== "current") steps.push(bridgeStep(ctx, "install"))
    // The maintenance "switch" choice is the consent; no second "Apply this plan?" prompt.
    const outcome = await executePlan(ctx, "Switch to the published package", steps, { approved: true })
    // A real failure or missing confirmation always wins over a concurrent
    // cancellation request; only a cancelled plan maps to 130.
    if (outcome.status === "cancelled") {
      reportCancelledPlan(ctx, outcome)
      return 130
    }
    const code = planExitCode(outcome)
    if (code !== 0) return code
    const applied = await maybeApplyBridge(ctx, detection.spicetify.path, detection.bridge.registration !== "current")
    return applied.code
  }
  if (choice === "both" || choice === "spicetify" || choice === "update") ctx.options.allowSpicetifyUpgrade = true
  // The maintenance choice is the single consent for the selected update; the
  // update plan must not ask again. Apply keeps its separate consent.
  ctx.options.yes = true
  // runUpdate already distinguishes its own cancellation (130) from a real
  // failure (1) and a missing confirmation (2); never override its code.
  // Marketplace fakes (tests) flow through so maintenance stays hermetic.
  if (choice === "update") return runUpdate(ctx, updateKind ?? "plugin", {
    ...(deps.inspectMarketplace ? { inspectMarketplace: deps.inspectMarketplace } : {}),
    ...(deps.installMarketplace ? { installMarketplace: deps.installMarketplace } : {}),
  })
  return runUpdate(ctx, choice === "both" ? "both" : choice === "spicetify" ? "spicetify" : "plugin", {
    ...(deps.inspectMarketplace ? { inspectMarketplace: deps.inspectMarketplace } : {}),
    ...(deps.installMarketplace ? { installMarketplace: deps.installMarketplace } : {}),
  })
}

/**
 * Intelligent setup. Plan cancellation runs no further steps in that plan;
 * earlier separately-approved prerequisite installs (for example Spicetify)
 * are reported, not rolled back, because external package-manager operations
 * cannot be reliably reversed.
 */
export async function runSetup(ctx: OperationContext, deps: EnsureSpicetifyDeps = {}): Promise<number> {
  const { ui } = ctx
  const startedAt = ctx.runtime.now()
  if (ctx.cancel.requested) return 130
  printPrerequisiteSummary(ctx)
  if (!ctx.detection.windows) {
    ui.error("V0.6.0 supports Windows only. No changes were made.")
    return 1
  }
  if (!ctx.detection.opencode.available) {
    ui.section("OpenCode is required")
    ui.line(`  Install OpenCode ${MIN_OPENCODE} or newer: ${OPENCODE_URL}`)
    const ready = await retryPrerequisite(ctx, (detection) => detection.opencode.available, "OpenCode")
    if (ctx.cancel.requested) return 130
    if (!ready) return 1
  }
  if (!ctx.detection.opencode.nativeCommands) {
    ui.error(`This OpenCode version lacks native plugin management (\`opencode plugin add\`). Requires OpenCode ${MIN_OPENCODE} or newer; no changes were made. Upgrade OpenCode first.`)
    return 1
  }
  if (!ctx.detection.spotify.installed) {
    ui.section("Spotify Desktop is required")
    ui.line(`  Install Spotify Desktop for Windows: ${SPOTIFY_URL}`)
    if (ctx.detection.spotify.store) ui.warn("A Store build was detected earlier; it may require Spicetify to be re-applied after restarts.")
    const ready = await retryPrerequisite(ctx, (detection) => detection.spotify.installed, "Spotify Desktop")
    if (ctx.cancel.requested) return 130
    if (!ready) return 1
  }
  if (ctx.options.dryRun) {
    ui.section("Dry-run installation plan")
    let step = 1
    if (!ctx.detection.spicetify.available) ui.line(`  ${step++}. Install Spicetify with the pinned official installer (SHA-256 + Authenticode verified; manual with --spicetify=manual).`)
    if (ctx.options.marketplace !== false) ui.line(`  ${step++}. Install the Spicetify Marketplace by default (skip with --no-marketplace).`)
    ui.line(`  ${step++}. Register the published package in the global OpenCode configuration.`)
    ui.line(`  ${step++}. Provision the Spotify integration (bridge extension).`)
    if (ctx.options.noApply) ui.line(`  ${step}. Leave \`spicetify apply\` skipped (--no-apply).`)
    else ui.line(`  ${step}. Run \`spicetify apply\` automatically (backup created first when needed).`)
    ui.line("  No files, configuration, registrations, or Spotify state were changed.")
    return 0
  }
  const spicetifyWasMissing = !ctx.detection.spicetify.available
  if (ctx.cancel.requested) return 130
  const spicetify = await ensureSpicetify(ctx, deps)
  if (spicetify !== "ready") {
    if (spicetify === "cancelled") {
      // Report an already-completed prerequisite install instead of hiding it
      // behind the cancellation message.
      if (spicetifyWasMissing && ctx.detection.spicetify.available) {
        ui.warn("Completed before cancellation: Spicetify installation. It is left in place; rerun setup to continue.")
      }
      return 130
    }
    if (spicetify === "declined") return 0
    if (spicetify === "confirmation-required") return 2
    return 1
  }

  // ISS-1: a fresh official install only lays down %LOCALAPPDATA%\spicetify.
  // Initialize %APPDATA%\spicetify (config-xpui.ini, Extensions/, Backup/)
  // before any bridge install/registration. Any failure halts here with the
  // full unwrapped error; the bridge is never attempted against an
  // uninitialized Spicetify directory.
  if (ctx.cancel.requested) return 130
  const stateInit = await ensureSpicetifyFirstRun(ctx.runtime, ctx.detection.spicetify.path, { cancel: ctx.cancel })
  if (stateInit.cancelled || ctx.cancel.requested) return 130
  if (stateInit.code !== 0 || !stateInit.initialized) {
    ui.error(stateInit.error ?? "Spicetify state initialization failed; the bridge was not attempted.")
    return 1
  }

  const detection = ctx.detection
  if (detection.opencode.plugin.state === "unknown") {
    ui.error(`Global registration state is unknown (inspection failed: ${detection.opencode.plugin.detail ?? "plugin list did not complete"}). Rerun \`npx opencode-spotify doctor\`; no changes were made and no blind retry was attempted.`)
    return 1
  }
  // Registered installs (including a local development path) enter the
  // maintenance menu so repair/uninstall stay reachable.
  if (detection.opencode.plugin.registered) return maintenance(ctx, deps)
  if (ctx.cancel.requested) return 130

  const localProject = (await projectPlugins(ctx.runtime)).find((entry) => isSpotifyPluginId(entry.id) && /[\\/]/.test(entry.source))
  if (localProject) {
    ui.warn(`This project also configures a local plugin at ${localProject.source}. The installer leaves project config untouched.`)
  }

  const steps: PlanStep[] = []
  if (detection.opencode.plugin.local) {
    const localSpec = detection.opencode.plugin.spec
    if (localSpec) {
      steps.push({ id: "remove-local", description: `Remove the existing local registration ${localSpec}`, mutates: true,
        run: async () => {
          const result = await removeGlobalPlugin(cancelAwareRuntime(ctx.runtime, ctx.cancel), localSpec)
          if (isCancelledResult(result)) {
            throw cancelledStepError("remove-local", "Removing the local registration was cancelled")
          }
          if (result.code !== 0) throw new Error(result.error ?? "opencode plugin remove failed")
        } })
    }
    steps.push(registrationStep(ctx, null))
  } else if (!detection.opencode.plugin.registered) {
    steps.push(registrationStep(ctx, null))
  }
  const bridgeNeeded = !detection.bridge.installed || detection.bridge.registration !== "current"
  if (bridgeNeeded) steps.push(bridgeStep(ctx, detection.bridge.credentialValid ? "repair" : "install"))
  if (!steps.length) {
    ui.success("The installation is already complete and current.")
    // Still ensure Marketplace + apply on an already-complete install so a
    // missing Marketplace is not silently skipped.
    const mp = await ensureMarketplace(ctx, deps)
    if (ctx.cancel.requested) return 130
    const ap = await maybeApplyBridge(ctx, ctx.detection.spicetify.path, mp.installed)
    if (ap.code !== 0) return ap.code
    printSeamlessFinalReport(ctx, {
      status: ap.applied ? "Installed and applied" : "Installed (already up to date)",
      pluginVersion: ctx.detection.opencode.plugin.version,
      configPath: ctx.detection.opencode.configPath,
      spicetifyVersion: ctx.detection.spicetify.version,
      spicetifyPath: ctx.detection.spicetify.path,
      marketplace: mp.status,
      apply: ctx.options.noApply ? "skipped (--no-apply)" : ap.applied ? "applied" : "already up to date",
      durationMs: Math.max(0, ctx.runtime.now() - startedAt),
      verboseExtras: ctx.options.verbose ? [
        `Installer SHA-256: ${OFFICIAL_INSTALLER_SHA256} (${OFFICIAL_INSTALLER_BYTES} B)`,
        `Installer revision: ${SPICETIFY_INSTALL_REVISION}`,
      ] : [],
    })
    return 0
  }
  if (ctx.cancel.requested) return 130
  // Seamless: zero "Apply this plan?" prompt. Dry-run already returned above.
  const outcome = await executePlan(ctx, "Installation plan", steps, { approved: true })
  // Cancellation only wins when the plan itself was cancelled. A real failure
  // (1) or a missing confirmation (2) always keeps its own exit code.
  if (outcome.status === "cancelled") {
    reportCancelledPlan(ctx, outcome)
    return 130
  }
  const code = planExitCode(outcome)
  if (code !== 0) {
    // ISS-4: refresh detected state before reporting the failure, so a
    // later-step failure never prints a stale "not registered" summary for
    // an earlier step that actually succeeded (e.g. `opencode plugin add`
    // succeeded but the bridge then failed).
    try {
      refresh(ctx, await detectEnvironment(ctx.runtime))
    } catch {
      // Keep the prior detection; the plan error below is authoritative.
    }
    if (ctx.detection.opencode.plugin.registered) {
      ui.line(`  Global plugin: ${ctx.detection.opencode.plugin.version ?? "unknown"} (registered; a later step failed)`)
    }
    if (spicetifyWasMissing && ctx.detection.spicetify.available) {
      ui.warn("Completed before this plan: Spicetify installation. It is left in place; rerun setup to continue.")
    }
    return code
  }

  const verified = await detectEnvironment(ctx.runtime)
  refresh(ctx, verified)
  if (verified.opencode.plugin.state === "unknown") {
    ui.error(`Global registration state is unknown (inspection failed: ${verified.opencode.plugin.detail ?? "plugin list did not complete"}). Use \`npx opencode-spotify doctor\` for details; no blind retry was attempted.`)
    return 1
  }
  if (!verified.opencode.plugin.registered || verified.opencode.plugin.local) {
    ui.error("Global registration could not be verified. Use `npx opencode-spotify doctor` for details.")
    return 1
  }
  if (!verified.bridge.installed || verified.bridge.registration !== "current") {
    ui.error("The bridge could not be verified after installation. Use `npx opencode-spotify repair`.")
    return 1
  }
  // Check cancellation before apply starts, never between apply and verification.
  if (ctx.cancel.requested) return 130
  // Marketplace installs by default after Spicetify is ready and before
  // `spicetify apply`. Soft-fail: warnings continue, never a failure. A newly
  // installed Marketplace must also be applied, even when the bridge was
  // already active on disk.
  const mp = await ensureMarketplace(ctx, deps)
  if (ctx.cancel.requested) return 130
  // Seamless auto-apply: a registration-only run still applies when Marketplace
  // was newly installed; --no-apply opts out explicitly.
  const applied = await maybeApplyBridge(ctx, verified.spicetify.path, bridgeNeeded || mp.installed)
  if (applied.code !== 0) return applied.code
  printSeamlessFinalReport(ctx, {
    status: applied.applied ? "Installed and applied" : ctx.options.noApply ? "Installed (apply skipped)" : "Installed (already up to date)",
    pluginVersion: verified.opencode.plugin.version,
    configPath: verified.opencode.configPath,
    spicetifyVersion: verified.spicetify.version,
    spicetifyPath: verified.spicetify.path,
    marketplace: mp.status,
    apply: ctx.options.noApply ? "skipped (--no-apply)" : applied.applied ? "applied" : bridgeNeeded ? "already up to date" : "already up to date",
    durationMs: Math.max(0, ctx.runtime.now() - startedAt),
    verboseExtras: ctx.options.verbose ? [
      `Installer SHA-256: ${OFFICIAL_INSTALLER_SHA256} (${OFFICIAL_INSTALLER_BYTES} B)`,
      `Installer revision: ${SPICETIFY_INSTALL_REVISION}`,
    ] : [],
  })
  return 0
}
