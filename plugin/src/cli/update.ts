// Update workflow (B09).
//
// Update is deliberately channel-aware and official-installer-only:
//   * installed vs target versions come from update-plan.ts (single source of
//     truth); an older registry tag is never advertised as an update and no
//     workflow ever downgrades or moves a stable install onto beta;
//   * every installed Spicetify copy (script, winget, scoop, choco, unknown)
//     updates through the pinned official installer to the latest stable
//     GitHub release (legacy-to-official migration; no second copy, no
//     manager mixing); a target is only considered when the published
//     version is a strict stable release;
//   * unknown owners are no longer refused or skipped: they migrate to the
//     official pipeline like every other owner.
//
// The owned bridge is synchronized to the selected plugin version while
// reusing valid credentials, and the known broken beta.2 bridge is repaired
// even when it happens to inspect as current.
//
// Cancellation is cooperative: every mutation receives ctx.cancel, protected
// steps finish once started, and a cancelled run returns 130 (never 1).
import { compareVersions } from "./compat.ts"
import { inspectOpenCode, addGlobalPlugin, removeGlobalPlugin, updateGlobalPlugin, listPlugins, neutralCwd, registrationReloadNeeded, stalePluginSpecs, verifyRegistrationWithRetries } from "./opencode.ts"
import { detectEnvironment } from "./detect.ts"
import { bridgeOperation } from "./bridge.ts"
import { fullStepFailure } from "./spicetify-official.ts"
import { upgradeSpicetify } from "./spicetify-official.ts"
import type { OfficialInstallerApproval, OfficialUpgradeOptions } from "./spicetify-official.ts"
import { OperationCancelled } from "./cancel.ts"
import type { CancelToken } from "./cancel.ts"
// Agent 1 owns src/cli/marketplace.ts. Import its contract types (do not
// redefine them here); the runtime load is dynamic with a soft-fail fallback.
// @ts-ignore – resolves once Agent 1's marketplace module lands.
import type * as MarketplaceContract from "./marketplace.ts"
import { sanitizeDetail } from "./runtime.ts"
import {
  announcePlan,
  cancelAwareRuntime,
  maybeApplyBridge,
  planExitCode,
  planReporter,
  planSkipOutcome,
  printSeamlessFinalReport,
  registrationSpec,
  runPlanSteps,
  specVersion,
} from "./plan.ts"
import { describePluginUpdate, isBrokenBeta2, type UpdateAvailability } from "./update-plan.ts"
import {
  createUpdateSummary,
  createUpdateViewModel,
  renderSpicetifyGuidance,
  renderUpdatePlan,
  renderUpdateScreen,
  renderUpdateSummary,
  spicetifyUpdateGuidance,
  toUpdatePlan,
  type UpdateViewModel,
} from "./ui/update-view.ts"
import { PLAN_MESSAGES, sanitizeMessage } from "./state.ts"
import type { CommandResult, InstallOwner, OperationContext, PlanStep, SpicetifyInfo } from "./types.ts"

/**
 * Forward a progress line to the structured reporter when one is attached,
 * keeping the legacy two-space Ui line otherwise (B06 contract). No percentage
 * is ever fabricated; progress stays indeterminate.
 */
function reportProgressLine(ctx: OperationContext, scope: string, line: string): void {
  const reporter = ctx.report
  if (reporter && typeof reporter.progress === "function") {
    try {
      reporter.progress(scope, line)
      return
    } catch {
      // A broken reporter must never abort the operation; use the Ui fallback.
    }
  }
  ctx.ui.line(`  ${line}`)
}

export type UpdateChoice = "auto" | "plugin" | "both" | "spicetify"

/** Owner-derived Spicetify update route. Always "official": every owner migrates to the pinned installer. */
export type SpicetifyUpdateMethod = "official" | "winget" | "scoop" | "choco" | "unsupported"

export function spicetifyUpdateMethod(_owner: InstallOwner): SpicetifyUpdateMethod {
  return "official"
}

const STRICT_STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/**
 * Strictly stable version (no prerelease/build suffix, no leading zeros) or
 * null. A published prerelease is never an achievable update target.
 */
export function stableSpicetifyVersion(value: string | null | undefined): string | null {
  const candidate = (value ?? "").trim().replace(/^v/i, "")
  return STRICT_STABLE.test(candidate) ? candidate : null
}

/**
 * The version an official-pipeline upgrade can actually install. Only a strict
 * stable published version may be advertised; anything else yields no target
 * rather than an invented one. The method is always official (legacy callers
 * may still pass a manager method; it is ignored).
 */
export function spicetifyUpdateTarget(_method: SpicetifyUpdateMethod, latest: string | null): string | null {
  return stableSpicetifyVersion(latest)
}

export function spicetifyUpdateDescription(_owner: InstallOwner): string {
  return "Upgrade Spicetify through its pinned official installer to the latest stable release (legacy manager copies migrate to official; no second copy)"
}

export type SpicetifyGateStatus =
  | "outdated"
  | "current"
  | "unknown"
  | "downgrade"
  | "not-installed"
  | "unsupported-owner"

export interface SpicetifyUpdateGate {
  status: SpicetifyGateStatus
  /** The owner-safe target that could be installed, when one exists. */
  achievable: string | null
  /** Set only when an update should run. */
  target: string | null
  installed: string | null
  owner: InstallOwner
  method: SpicetifyUpdateMethod
  /** Human wording for a state that must not be described as "current". */
  message?: string
}

/**
 * Gate a Spicetify update from the achievable target. Every owner (including
 * unknown and legacy manager copies) routes through the pinned official
 * installer to the latest stable release. A missing or prerelease published
 * version never turns into "current".
 */
export function spicetifyUpdateGate(input: {
  installed: string | null
  owner: InstallOwner
  latest: string | null | undefined
}): SpicetifyUpdateGate {
  const method = spicetifyUpdateMethod(input.owner)
  const achievable = spicetifyUpdateTarget(method, input.latest ?? null)
  const base = {
    installed: input.installed,
    owner: input.owner,
    method,
    achievable,
    target: null as string | null,
  }
  if (!input.installed) {
    return { ...base, status: "not-installed", message: "Spicetify is not detected; run `npx opencode-spotify setup` instead." }
  }
  if (!achievable) {
    const published = (input.latest ?? "").trim()
    return {
      ...base,
      status: "unknown",
      message: published
        ? `The published Spicetify version ${sanitizeMessage(published)} is not a strict stable release, so no official-installer update target is available.`
        : "The latest Spicetify version could not be determined, so no official-installer update target is available.",
    }
  }
  const compared = compareVersions(achievable, input.installed)
  if (compared === 1) return { ...base, status: "outdated", target: achievable }
  if (compared === 0) return { ...base, status: "current", message: `Spicetify ${input.installed} is current.` }
  if (compared === -1) {
    return {
      ...base,
      status: "downgrade",
      message: `The available Spicetify ${achievable} is older than installed ${input.installed}; downgrades are never automatic.`,
    }
  }
  return { ...base, status: "unknown", message: "Spicetify versions could not be compared, so no official-installer update will run." }
}

function gateAvailability(status: SpicetifyGateStatus): UpdateAvailability["spicetify"] {
  switch (status) {
    case "outdated": return "outdated"
    case "current": return "current"
    case "downgrade": return "downgrade"
    default: return "unknown"
  }
}

function pluginSpec(ctx: OperationContext): string | null {
  if (ctx.options.packageSpec) return ctx.options.packageSpec
  return ctx.detection.opencode.plugin.spec ?? (ctx.detection.opencode.plugin.registered ? "opencode-spotify" : null)
}

function bridgeNeedsRepair(ctx: OperationContext): boolean {
  return !ctx.detection.bridge.installed || ctx.detection.bridge.registration !== "current" ||
    (ctx.detection.bridge.configExists && !ctx.detection.bridge.credentialValid)
}

async function verifyVersion(ctx: OperationContext, expected: string): Promise<boolean> {
  const info = await inspectOpenCode(ctx.runtime)
  ctx.detection.opencode = info
  if (!info.plugin.registered || info.plugin.local) return false
  const compared = compareVersions(info.plugin.version, expected)
  return compared !== null && compared !== -1
}

/**
 * Test seams for update (no network in tests). The Spicetify upgrade seam
 * lets fakes stand in for the interactive official installer; the
 * Marketplace seams mirror setup.ts and default to the dynamic
 * `import("./marketplace.ts")` contract with soft-fail isolation.
 */
export interface UpdateDeps {
  upgradeSpicetify?: (
    runtime: OperationContext["runtime"],
    info: SpicetifyInfo,
    options: OfficialUpgradeOptions,
  ) => Promise<CommandResult>
  inspectMarketplace?: (
    runtime: OperationContext["runtime"],
    spicetify: SpicetifyInfo,
  ) => Promise<{ installed: boolean; registered: boolean }> | { installed: boolean; registered: boolean }
  installMarketplace?: (
    runtime: OperationContext["runtime"],
    spicetify: SpicetifyInfo,
    options?: { dryRun?: boolean; offline?: boolean; cancel?: CancelToken },
  ) => Promise<{ status: "already-installed" | "installed" | "dry-run" | "skipped-offline" | "failed"; error?: string; guidance?: string }>
    | { status: "already-installed" | "installed" | "dry-run" | "skipped-offline" | "failed"; error?: string; guidance?: string }
}

/**
 * Ensure the Marketplace after a Spicetify upgrade and before `spicetify
 * apply` (installed by default; opt out with `--no-marketplace`). Soft-fail:
 * warnings continue, never a failure. `dryRun`/`offline` flow through.
 */
export type MarketplaceUpdateStatus =
  | "installed"
  | "already installed"
  | "skipped (--no-marketplace)"
  | "skipped"
  | "failed (non-fatal)"
  | "dry-run"

export async function ensureMarketplaceAfterUpgrade(
  ctx: OperationContext,
  deps: Pick<UpdateDeps, "inspectMarketplace" | "installMarketplace"> = {},
): Promise<{ installed: boolean; status: MarketplaceUpdateStatus }> {
  if (ctx.options.marketplace === false) return { installed: false, status: "skipped (--no-marketplace)" }
  if (ctx.cancel.requested) return { installed: false, status: "skipped" }
  if (!ctx.detection.spicetify.available) return { installed: false, status: "skipped" }
  const runtime = cancelAwareRuntime(ctx.runtime, ctx.cancel)
  const spicetify = ctx.detection.spicetify
  try {
    const inspect = deps.inspectMarketplace ?? (await loadUpdateMarketplace())?.inspectMarketplace
    if (inspect) {
      try {
        const state = await inspect(runtime, spicetify)
        if (state && (state as { installed?: boolean }).installed === true &&
          (state as { registered?: boolean }).registered === true) {
          return { installed: false, status: "already installed" }
        }
      } catch (error) {
        ctx.ui.warn(`Marketplace inspection failed; continuing without it. Detail: ${sanitizeDetail(error instanceof Error ? error.message : "unknown error")}`)
        return { installed: false, status: "failed (non-fatal)" }
      }
    }
    const install = deps.installMarketplace ?? (await loadUpdateMarketplace())?.installMarketplace
    if (!install) {
      ctx.ui.warn("Spicetify Marketplace is not installed (marketplace module unavailable); continuing without it.")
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
    if (result.status === "skipped-offline") return { installed: false, status: "skipped" }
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

async function loadUpdateMarketplace(): Promise<{
  inspectMarketplace?: UpdateDeps["inspectMarketplace"]
  installMarketplace?: UpdateDeps["installMarketplace"]
} | null> {
  try {
    // @ts-ignore – Agent 1 owns marketplace.ts; resolves once that module lands.
    const mod = await import("./marketplace.ts") as {
      inspectMarketplace?: UpdateDeps["inspectMarketplace"]
      installMarketplace?: UpdateDeps["installMarketplace"]
    }
    if (!mod || (typeof mod.inspectMarketplace !== "function" && typeof mod.installMarketplace !== "function")) return null
    return mod
  } catch {
    return null
  }
}

/**
 * One Spicetify update step. Every owner (including legacy manager and
 * unknown copies) migrates through the pinned official installer pipeline;
 * managers are never invoked and no second copy is installed.
 *
 * The plan screen already obtained consent, so the approval callback only
 * displays the exact route details; it never asks a second time.
 */
async function spicetifyUpdateStep(ctx: OperationContext, deps: UpdateDeps = {}): Promise<PlanStep> {
  return {
    id: "upgrade-spicetify",
    description: spicetifyUpdateDescription(ctx.detection.spicetify.owner),
    mutates: true,
    // A started upgrade finishes and verifies before cancellation is honoured.
    interrupt: "protected",
    run: async () => {
      const options: OfficialUpgradeOptions = {
        dryRun: false,
        offline: ctx.options.offline,
        // Seamless auto-run: the verified pinned installer runs directly with
        // zero [y/N], even when the outer command is --non-interactive, as
        // long as a console exists for the upstream script's own prompts.
        nonInteractive: false,
        interactive: true,
        cancel: ctx.cancel,
        log: { out: (line: string) => reportProgressLine(ctx, "spicetify", line), err: (line: string) => ctx.log.err(line) },
        onProgress: (line: string) => reportProgressLine(ctx, "spicetify", line),
        beforeInteractive: async () => { await ctx.ui.suspend?.() },
        afterInteractive: async () => { await ctx.ui.resume?.() },
        approve: async (details: OfficialInstallerApproval) => {
          // Seamless: zero second question. Route details live behind --verbose.
          if (ctx.options.verbose) {
            ctx.ui.section("Spicetify upgrade plan")
            ctx.ui.kv("Method", "official installer (legacy copies migrate; no second copy)")
            ctx.ui.kv("Source", details.source)
            if (details.scriptUrl) ctx.ui.kv("Script", details.scriptUrl)
            if (details.scriptSha256) ctx.ui.kv("SHA-256", details.scriptSha256)
            for (const warning of details.warnings ?? []) ctx.ui.warn(warning)
          }
          return true
        },
      }
      // Legacy manager copies migrate: force the official pipeline even when
      // detection reports winget/scoop/choco/unknown. The official installer
      // owns the target from here on; managers are never invoked.
      const officialInfo: SpicetifyInfo = { ...ctx.detection.spicetify, owner: "script" }
      const upgrade = deps.upgradeSpicetify ?? upgradeSpicetify
      const result = await upgrade(
        cancelAwareRuntime(ctx.runtime, ctx.cancel),
        officialInfo,
        options,
      )
      if (result.cancelled) throw new OperationCancelled("upgrade-spicetify", "Spicetify upgrade cancelled")
      if (result.code !== 0 || result.timedOut) {
        throw new Error(result.error ?? (result.timedOut ? "Spicetify upgrade timed out; state is uncertain" : "Spicetify upgrade failed"))
      }
    },
  }
}

async function verifySpicetify(ctx: OperationContext): Promise<void> {
  const next = await detectEnvironment(ctx.runtime)
  ctx.detection = next
  if (!next.spicetify.available) throw new Error("Spicetify is no longer detected after the upgrade")
}

function updateModel(
  ctx: OperationContext,
  pluginInfo: ReturnType<typeof describePluginUpdate>,
  spicetifyStatus: ReturnType<typeof gateAvailability>,
  spicetifyTarget: string | null,
): UpdateViewModel {
  return createUpdateViewModel({
    detection: ctx.detection,
    versions: {
      ...ctx.versions,
      // The screen must report the achievable owner-safe target, not a newer
      // registry tag that no owner-safe route can install.
      spicetify: { ...ctx.versions.spicetify, latest: spicetifyTarget },
    },
    pluginUpdate: pluginInfo,
    spicetifyStatus,
    // The verified-release marker/routing was retired with the official
    // installer pipeline (B05); never present a verified-zip path here.
    verifiedSpicetifyInstall: false,
  })
}

/**
 * Show the official-installer-only guidance. All owners (including legacy
 * manager copies and unknown) migrate through the pinned official installer;
 * manager commands are never shown and no owner is refused.
 */
function renderOwnerGuidance(ctx: OperationContext): void {
  const owner = ctx.detection.spicetify.owner
  const guidance = spicetifyUpdateGuidance(owner, { verifiedInstall: false })
  renderSpicetifyGuidance(ctx.ui, {
    ...guidance,
    method: spicetifyUpdateDescription(owner),
    command: null,
    lines: [
      "Every Spicetify copy updates through the pinned official installer to the latest stable release.",
      "Legacy manager copies (winget/Scoop/Chocolatey) migrate to the official pipeline; no second copy is installed and managers are not mixed.",
      ...guidance.lines.filter((line) => line.startsWith("Docs:")),
    ],
    warning: undefined,
  })
}

/**
 * Render the plan once, then auto-execute with zero "Apply this plan?" prompt
 * (seamless Install/Update/Repair). Dry-run still prints without mutating;
 * cancellation still stops before the first step.
 *
 * Cancel/dry-run wording is taken from the shared PLAN_MESSAGES (via plan.ts).
 */
async function presentAndRunPlan(ctx: OperationContext, title: string, steps: PlanStep[]): Promise<number> {
  if (ctx.cancel.requested) {
    ctx.cancel.settle("cancelled")
    ctx.ui.warn(PLAN_MESSAGES.cancelled)
    return 130
  }
  const plan = toUpdatePlan(title, steps)
  if (!planReporter(ctx)) renderUpdatePlan(ctx.ui, plan)
  announcePlan(ctx, title, steps, { render: false })
  if (!steps.length) {
    ctx.ui.status("info", PLAN_MESSAGES.nothingToDo)
    return 0
  }
  // Seamless: pre-approved. --dry-run prints the plan via planSkipOutcome.
  if (ctx.options.dryRun) return planExitCode(planSkipOutcome(ctx, steps, "dry-run"))
  const code = planExitCode(await runPlanSteps(steps, ctx, { announce: false }))
  if (code !== 0) {
    // ISS-4: refresh detected state before the caller reports the failure, so
    // a later-step failure never prints a stale "not registered" summary for
    // an earlier step that actually succeeded.
    try {
      ctx.detection = await detectEnvironment(ctx.runtime)
    } catch {
      // Keep the prior detection; the plan error is authoritative.
    }
  }
  return code
}

function bridgeSyncStep(ctx: OperationContext, reason: string): PlanStep {
  const reuseCredentials = ctx.detection.bridge.credentialValid
  return {
    id: "sync-bridge",
    description: `${reason} (${reuseCredentials ? "existing setup kept" : "missing/invalid setup regenerated"})`,
    mutates: true,
    interrupt: "protected",
    run: async () => {
      const result = await bridgeOperation(cancelAwareRuntime(ctx.runtime, ctx.cancel), reuseCredentials ? "repair" : "install", {
        spicetifyPath: ctx.detection.spicetify.path,
        dryRun: false,
        yes: true,
      })
      if (result.cancelled) throw new OperationCancelled("sync-bridge", "Bridge synchronization cancelled")
      if (result.code !== 0) {
        // ISS-1: print the full unwrapped error now; the plan runner only
        // repeats a truncated summary afterwards.
        const failure = result.error ?? "Bridge synchronization failed"
        ctx.ui.error(failure)
        throw new Error(failure)
      }
    },
  }
}

/**
 * The running installer binary as an update target. The binary itself is a
 * newer release the user explicitly invoked (e.g. via npx): when it is
 * strictly newer than the registered plugin it is selectable as an update
 * target alongside the registry target (max wins). Channel-compatible pairs
 * (beta installs, or a stable installer for a stable install) always qualify;
 * a stable install never auto-migrates to a prerelease channel unless the
 * user explicitly ran that newer prerelease binary, in which case the
 * invocation itself is the channel choice. Never a downgrade or reinstall.
 */
export function installerUpdateTarget(
  installed: string | null,
  installerVersion: string | null | undefined,
  registryTarget: string | null,
): string | null {
  const installer = (installerVersion ?? "").trim()
  if (!installed || !installer) return null
  if (compareVersions(installer, installed) !== 1) return null
  const channelCompatible = /-/.test(installed) || !/-/.test(installer)
  if (channelCompatible) return installer
  if (!registryTarget || compareVersions(installer, registryTarget) === 1) return installer
  return null
}

/**
 * The update (optionally with an official-installer Spicetify CLI upgrade
 * first) and its owned bridge. Never downgrades, never replaces a local
 * development plugin, and never lets an update switch channels.
 */
export async function runUpdate(ctx: OperationContext, choice: UpdateChoice = "auto", deps: UpdateDeps = {}): Promise<number> {
  const { ui, detection } = ctx
  const startedAt = ctx.runtime.now()
  if (ctx.cancel.requested) {
    ctx.cancel.settle("cancelled")
    ui.warn(PLAN_MESSAGES.cancelled)
    return 130
  }
  if (!detection.windows) {
    ui.error("Updates are supported on Windows only. No changes were made.")
    return 1
  }
  if (detection.opencode.plugin.local) {
    ui.error("The registered plugin is a local development path. Run `npx opencode-spotify setup` to switch deliberately; updates never replace it.")
    return 1
  }
  const installed = detection.opencode.plugin.version
  const latestStable = ctx.versions.plugin.latest
  const latestBeta = ctx.versions.plugin.latestBeta ?? null
  if (detection.opencode.plugin.state === "unknown") {
    ui.error(`Plugin registration state is unknown (inspection failed: ${detection.opencode.plugin.detail ?? "plugin list did not complete"}). Rerun \`npx opencode-spotify doctor\`; no changes were made.`)
    return 1
  }
  if (!installed) {
    ui.error("The plugin is not registered globally. Run `npx opencode-spotify setup` first.")
    return 1
  }

  // Channel-aware comparison via the single source of truth. Never advertises
  // an older registry tag as an update; never downgrades; never labels a
  // prerelease stable. Stable stays on stable; beta sees newer beta or stable.
  // The running installer binary is itself a newer release the user invoked:
  // max(registryTarget, installerVersion) is selectable when strictly newer.
  let pluginInfo = describePluginUpdate(installed, latestStable, latestBeta)
  let latest = pluginInfo.target
  const installerTarget = installerUpdateTarget(installed, ctx.installerVersion, latest)
  if (installerTarget && (!latest || compareVersions(installerTarget, latest) === 1)) {
    latest = installerTarget
    pluginInfo = { ...pluginInfo, status: "update-available", target: latest }
  }
  if (!latest) {
    if (pluginInfo.status === "unknown" || (!latestStable && !latestBeta)) {
      ui.error(`No published version could be determined${ctx.versions.plugin.error ? `: ${ctx.versions.plugin.error}` : "."}`)
      ui.warn("Use `--offline` only for diagnostics. Retry when the npm registry is reachable.")
      return 1
    }
    if (pluginInfo.status === "registry-older") {
      const older = [latestStable, latestBeta].filter((value): value is string => !!value).join(", ")
      ui.error(`The registry reports ${older}, which is older than installed ${installed}. Downgrades are never automatic.`)
      return 1
    }
  }

  const pluginOutdated = latest !== null
  const spicetifyInstalled = detection.spicetify.version
  // Achievable official-installer target. A non-stable/unavailable published
  // version is never treated as an update, and never reported as "current".
  // Every owner (including unknown/legacy manager copies) migrates to official.
  const spicetifyGate = spicetifyUpdateGate({
    installed: spicetifyInstalled,
    owner: detection.spicetify.owner,
    latest: ctx.versions.spicetify.latest,
  })
  const spicetifyStatus = gateAvailability(spicetifyGate.status)
  const spicetifyOutdated = spicetifyGate.status === "outdated"
  const brokenBeta2 = isBrokenBeta2(installed)

  // Seamless: an explicitly requested combined update auto-runs through the
  // pinned official installer (SHA-256 + Authenticode verified) with zero
  // extra authorization prompts.
  if (choice === "both") ctx.options.allowSpicetifyUpgrade = true

  // C17 update screen: installed versions and backend channel verdicts only.
  const model = updateModel(ctx, pluginInfo, spicetifyStatus, spicetifyGate.achievable)
  renderUpdateScreen(ui, model, {
    allowSpicetifyUpgrade: ctx.options.allowSpicetifyUpgrade,
    offline: ctx.options.offline,
  })
  if (spicetifyOutdated) renderOwnerGuidance(ctx)

  // ---- seamless auto-selection (zero prompts) -------------------------------
  // `auto` moves everything outdated at once: plugin + Spicetify via the
  // pinned official installer. No selection sub-menu, no second confirmation.
  // Explicit `both`/`plugin`/`spicetify` still honours the requested scope.
  let pluginSelected = choice === "both" || choice === "plugin"
  let spicetifySelected = choice === "both" || choice === "spicetify"
  if (choice === "auto") {
    pluginSelected = pluginOutdated
    spicetifySelected = spicetifyOutdated
    // Seamless auto-allow: an outdated Spicetify auto-migrates through the
    // pinned official installer (SHA-256 + Authenticode verified).
    if (spicetifySelected) ctx.options.allowSpicetifyUpgrade = true
  } else if (spicetifySelected) {
    ctx.options.allowSpicetifyUpgrade = true
  }

  if (ctx.cancel.requested) {
    ctx.cancel.settle("cancelled")
    ui.warn(PLAN_MESSAGES.cancelled)
    return 130
  }

  // ---- Spicetify eligibility ----------------------------------------------
  const spicetifyOnly = spicetifySelected && !pluginSelected
  if (spicetifySelected && !spicetifyOutdated) {
    if (spicetifyGate.status === "current") {
      // Only a real comparison may claim "current".
      ui.success(`Spicetify ${spicetifyInstalled ?? "unknown"} is current.`)
    } else if (spicetifyOnly) {
      // An explicitly requested Spicetify-only update cannot be honoured.
      ui.error(spicetifyGate.message ?? "A Spicetify update cannot be planned safely.")
      return 1
    } else {
      // A combined update must still update the plugin: skip Spicetify only.
      ui.warn(`Skipping the Spicetify update. ${spicetifyGate.message ?? "No official-installer update target is available."}`)
    }
    spicetifySelected = false
  }

  if (spicetifySelected) {
    if (!spicetifyInstalled) {
      ui.error("Spicetify is not detected; run `npx opencode-spotify setup` instead.")
      return 1
    }
    // Seamless: the pinned official installer auto-runs with zero [y/N].
    ctx.options.allowSpicetifyUpgrade = true
  }

  if (pluginSelected && !pluginOutdated) pluginSelected = false

  // ---- spicetify-only path (seamless, zero prompts) -------------------------
  if (spicetifySelected && !pluginSelected) {
    ui.section("Spicetify update")
    const upgradeCode = await presentAndRunPlan(ctx, "Upgrade Spicetify CLI", [await spicetifyUpdateStep(ctx, deps)])
    if (upgradeCode !== 0) return upgradeCode
    if (ctx.options.dryRun) return 0
    await verifySpicetify(ctx)
    // Marketplace installs by default after the upgrade and before apply.
    const mpOnly = await ensureMarketplaceAfterUpgrade(ctx, deps)

    const bridgeWasNeeded = bridgeNeedsRepair(ctx)
    if (bridgeWasNeeded) {
      const bridgeCode = await presentAndRunPlan(ctx, "Synchronize bridge", [bridgeSyncStep(ctx, "Synchronize the Spotify integration after the Spicetify update")])
      if (bridgeCode !== 0) return bridgeCode
      const next = await detectEnvironment(ctx.runtime)
      ctx.detection = next
    }
    // A Spicetify upgrade always ends with an auto-apply, even when the
    // bridge was already healthy: the new CLI build needs an apply to take
    // effect. --no-apply opts out explicitly.
    const applied = await maybeApplyBridge(ctx, ctx.detection.spicetify.path, true)
    if (applied.code !== 0) return applied.code
    renderUpdateSummary(ui, createUpdateSummary({
      plugin: { installed: ctx.detection.opencode.plugin.version ?? installed, target: null, changed: false },
      spicetify: {
        version: ctx.detection.spicetify.version ?? spicetifyInstalled,
        changed: true,
        owner: ctx.detection.spicetify.owner,
      },
      bridge: {
        synchronized: bridgeWasNeeded,
        applied: applied.applied,
        pending: !applied.applied,
      },
      nextSteps: ["Restart running OpenCode processes if the bridge was re-applied (or run `opencode service restart`).", "Playback is not verified by this command."],
    }))
    printSeamlessFinalReport(ctx, {
      status: applied.applied ? "Updated and applied" : ctx.options.noApply ? "Updated (apply skipped)" : "Updated (already up to date)",
      pluginVersion: ctx.detection.opencode.plugin.version,
      configPath: ctx.detection.opencode.configPath,
      spicetifyVersion: ctx.detection.spicetify.version,
      spicetifyPath: ctx.detection.spicetify.path,
      marketplace: mpOnly.status,
      apply: ctx.options.noApply ? "skipped (--no-apply)" : applied.applied ? "applied" : "already up to date",
      durationMs: Math.max(0, ctx.runtime.now() - startedAt),
      verboseExtras: [],
    })
    return 0
  }

  // ---- combined Spicetify upgrade first (seamless) --------------------------
  // Tracks a Marketplace install performed above so the final apply covers
  // it even when the bridge was already healthy.
  let marketplaceInstalled = false
  let marketplaceStatus: MarketplaceUpdateStatus = "skipped"
  if (spicetifySelected) {
    ui.section("Spicetify update")
    const code = await presentAndRunPlan(ctx, "Upgrade Spicetify CLI", [await spicetifyUpdateStep(ctx, deps)])
    if (code !== 0) return code
    if (ctx.options.dryRun) return 0
    await verifySpicetify(ctx)
    // Marketplace installs by default after the upgrade and before apply.
    const mpCombined = await ensureMarketplaceAfterUpgrade(ctx, deps)
    marketplaceInstalled = mpCombined.installed
    marketplaceStatus = mpCombined.status
  }

  // ---- plugin + bridge plan ------------------------------------------------
  const steps: PlanStep[] = []
  if (pluginSelected) {
    const oldSpec = pluginSpec(ctx)
    const target = registrationSpec(ctx, latest)
    steps.push({
      id: "update-global-registration",
      description: `Replace the global registration ${oldSpec ?? installed} with ${target}`,
      mutates: true,
      interrupt: "protected",
      run: async () => {
        const runtime = cancelAwareRuntime(ctx.runtime, ctx.cancel)
        if (oldSpec && specVersion(oldSpec)) {
          // Remove EVERY stale registry spec, not just the detected one:
          // duplicate entries keep `plugin list` pinned to the old version
          // while the re-add is a no-op ("already configured").
          const listed = await listPlugins(runtime, neutralCwd(runtime)).catch(() => null)
          // Fall back to the detected spec when the re-list fails, so a
          // listing outage degrades to the previous single-remove behavior.
          const stale = listed
            ? stalePluginSpecs(listed, target)
            : oldSpec && specVersion(oldSpec) && oldSpec !== target ? [oldSpec] : []
          for (const spec of stale) {
            if (ctx.cancel.requested) throw new OperationCancelled("update-global-registration", "Registration update cancelled")
            const removed = await removeGlobalPlugin(runtime, spec)
            if (removed.cancelled) throw new OperationCancelled("update-global-registration", "Registration update cancelled")
            if (removed.code !== 0) {
              if (spec === oldSpec) throw new Error(removed.error ?? "opencode plugin remove failed")
              ctx.ui.warn(`Could not remove stale registration ${spec}; continuing with the remaining entries. Detail: ${removed.error ?? "unknown error"}`)
            }
          }
          const added = await addGlobalPlugin(runtime, target, { log: (line) => ctx.ui.line(`  ${line}`) })
          if (added.code !== 0) {
            // ISS-4: a failed/timed-out add may have completed server-side:
            // verify with bounded retries (plus the global config fallback)
            // before any rollback so a good new registration is never replaced.
            // A real add failure always wins over a concurrent cancellation
            // request, so the verification runs without the token.
            const reconciled = await verifyRegistrationWithRetries(runtime, { expectedId: target })
            // ISS-1: print the full unwrapped error now; the plan runner only
            // repeats a truncated summary afterwards.
            const failUpdate = (message: string): never => {
              ctx.ui.error(message)
              throw new Error(message)
            }
            if (reconciled.state === "registered") {
              ctx.ui.warn(`Registration reported failure but is now listed; keeping it and skipping rollback. Detail: ${added.error ?? "unknown error"}`)
            } else if (reconciled.state === "unknown") {
              failUpdate(fullStepFailure({
                step: "opencode plugin add failed",
                file: "opencode",
                args: ["plugin", "add", target],
                result: added,
                hint: `Verification also failed (${reconciled.detail ?? "plugin list did not complete"}); state is unknown, rollback skipped. Run \`npx opencode-spotify doctor\`.`,
              }))
            } else {
              // Verified absent only: best-effort rollback to the known-good spec.
              const rolledBack = await addGlobalPlugin(runtime, oldSpec).catch(() => undefined)
              if (!rolledBack || rolledBack.code !== 0) {
                failUpdate(fullStepFailure({
                  step: "opencode plugin add failed and the rollback to the previous registration also failed",
                  file: "opencode",
                  args: ["plugin", "add", target],
                  result: added,
                  hint: `Rollback detail: ${rolledBack?.error ?? "unknown error"}. Run \`npx opencode-spotify doctor\`, then re-register ${oldSpec} manually.`,
                }))
              }
              failUpdate(added.error ?? "opencode plugin add failed; the previous registration was restored")
            }
          }
        } else {
          const updated = await updateGlobalPlugin(runtime, oldSpec ?? "opencode-spotify")
          if (updated.cancelled) throw new OperationCancelled("update-global-registration", "Registration update cancelled")
          if (updated.code !== 0) throw new Error(updated.error ?? "opencode plugin update failed")
        }
      },
    })
  }

  // Sync the bridge when the plugin moves, when it is broken/missing, or for
  // the known broken beta.2 (which can inspect as current yet fail at runtime).
  const bridgeBefore = bridgeNeedsRepair(ctx)
  const bridgeSyncNeeded = bridgeBefore || pluginSelected || brokenBeta2
  if (bridgeSyncNeeded) {
    const reason = brokenBeta2 && !pluginSelected && !bridgeBefore
      ? "Re-provision the known-broken beta.2 integration (recovery)"
      : pluginSelected
        ? "Synchronize OpenCode Spotify to the selected plugin version"
        : "Repair OpenCode Spotify (registration and Spotify integration)"
    steps.push(bridgeSyncStep(ctx, reason))
  }

  if (!steps.length) {
    ui.success("No supported update is available.")
    return 0
  }

  const code = await presentAndRunPlan(ctx, "Update plan", steps)
  if (code !== 0) {
    if (spicetifySelected) {
      ui.warn("Completed before this plan: Spicetify CLI update. It is left in place; rerun update to continue with the plugin.")
    }
    return code
  }
  if (ctx.options.dryRun) return 0

  const next = await detectEnvironment(ctx.runtime)
  ctx.detection = next
  if (pluginSelected && latest && !(await verifyVersion(ctx, latest))) {
    if (registrationReloadNeeded(ctx.detection.opencode.plugin, latest)) {
      ui.error(`The global configuration already targets ${latest} but OpenCode still reports ${ctx.detection.opencode.plugin.version ?? "an older version"}. Restart running OpenCode processes (or run \`opencode service restart\`), then rerun \`npx opencode-spotify update\`.`)
    } else {
      ui.error("The plugin registration did not verify at the requested version. Run `npx opencode-spotify doctor`.")
    }
    return 1
  }
  if (bridgeSyncNeeded && (!next.bridge.installed || next.bridge.registration !== "current")) {
    ui.error("The bridge is not synchronized after the update. Run `npx opencode-spotify repair`.")
    return 1
  }
  const applied = await maybeApplyBridge(ctx, next.spicetify.path, bridgeSyncNeeded || marketplaceInstalled)
  if (applied.code !== 0) return applied.code
  renderUpdateSummary(ui, createUpdateSummary({
    plugin: {
      installed: next.opencode.plugin.version ?? installed,
      target: latest,
      changed: pluginSelected,
      verified: pluginSelected,
    },
    spicetify: {
      version: next.spicetify.version ?? spicetifyInstalled,
      changed: spicetifySelected,
      owner: next.spicetify.owner,
    },
    bridge: {
      synchronized: bridgeSyncNeeded,
      applied: applied.applied,
      pending: bridgeSyncNeeded && !applied.applied,
    },
  }))
  printSeamlessFinalReport(ctx, {
    status: applied.applied ? "Updated and applied" : ctx.options.noApply ? "Updated (apply skipped)" : "Updated (already up to date)",
    pluginVersion: next.opencode.plugin.version,
    configPath: next.opencode.configPath,
    spicetifyVersion: next.spicetify.version,
    spicetifyPath: next.spicetify.path,
    marketplace: spicetifySelected ? marketplaceStatus : "already installed",
    apply: ctx.options.noApply ? "skipped (--no-apply)" : applied.applied ? "applied" : "already up to date",
    durationMs: Math.max(0, ctx.runtime.now() - startedAt),
    verboseExtras: [],
  })
  return 0
}

/** Apply a prepared bridge and report pending apply consistently. */
export async function applyOnly(ctx: OperationContext): Promise<number> {
  const result = await applyBridgeCompat(ctx)
  if (result.code !== 0) {
    ctx.ui.error(`spicetify apply failed${result.error ? `: ${result.error}` : "."}`)
    return 1
  }
  ctx.ui.success("Spicetify changes applied.")
  return 0
}

async function applyBridgeCompat(ctx: OperationContext) {
  const { applyBridge } = await import("./bridge.ts")
  return applyBridge(cancelAwareRuntime(ctx.runtime, ctx.cancel), {
    spicetifyPath: ctx.detection.spicetify.path,
    // B06: apply progress goes to the structured reporter when attached,
    // with the legacy two-space Ui line otherwise.
    onProgress: (line) => reportProgressLine(ctx, "apply", line),
  })
}

// Keep the imported SpicetifyInfo type referenced for API compatibility with
// callers that re-export this module's types during the B05 transition.
export type { SpicetifyInfo }
