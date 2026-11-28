import { test } from "node:test"
import assert from "node:assert/strict"
import {
  achievableSpicetifyTarget,
  ensureMarketplace,
  ensureSpicetify,
  resolvedSpicetifyTarget,
  runSetup,
  SPICETIFY_INSTALL_REVISION,
  spicetifyOfficialPin,
  stableVersion,
  EXISTING_INSTALL_PROMPT_WARNING,
  type EnsureSpicetifyDeps,
} from "../src/cli/setup.ts"
import { OFFICIAL_INSTALLER_BYTES, OFFICIAL_INSTALLER_SHA256 } from "../src/cli/compat.ts"
import type { OfficialInstallerApproval, OfficialInstallerOptions } from "../src/cli/spicetify-official.ts"
import type { SpicetifyRelease } from "../src/cli/spicetify-release.ts"
import { createCancelToken, type CancelToken } from "../src/cli/cancel.ts"
import { buildApprovalRequest } from "../src/cli/ui/install-wizard.ts"
import type { CommandResult, Detection } from "../src/cli/types.ts"
import { context, fakeDetection, fakePrompt, fakeReport, fakeRuntime, fakeUi } from "./cli-fixture.ts"
import type { FakeRuntime } from "./cli-fixture.ts"

// Dynamic target used by every test. It is deliberately NOT the retired
// hardcoded 2.46.7 target: setup must print whatever the release lookup found.
const TEST_LATEST = "2.49.3"
const RETIRED_TARGET = "2.46.7"

const DEFAULT_PREFLIGHT = [
  "PSVERSION=7.4.2",
  "LANGUAGEMODE=FullLanguage",
  "ELEVATED=False",
  "DRIVE=C:",
  "FREEMB=20480",
].join("\n")

function missingDetection(runtime: FakeRuntime): Detection {
  return fakeDetection(runtime, {
    spicetify: {
      available: false,
      path: null,
      version: null,
      owner: "unknown",
      configPath: null,
      extensionsDir: null,
      bridgeRegistered: false,
    },
  })
}

function officialRuntime(options: { available?: boolean; preflight?: string } = {}): FakeRuntime {
  const runtime = fakeRuntime()
  runtime.state.spicetify.available = options.available ?? false
  const baseRun = runtime.run.bind(runtime)
  runtime.run = async (file, args, execOptions) => {
    if (file.toLowerCase().includes("pwsh") && args.join(" ").includes("PSVERSION=")) {
      return { code: 0, stdout: options.preflight ?? DEFAULT_PREFLIGHT, stderr: "" }
    }
    return baseRun(file, args, execOptions)
  }
  return runtime
}

function wizardUi() {
  const ui = fakeUi()
  const hooks: string[] = []
  ui.suspend = async () => { hooks.push("suspend") }
  ui.resume = async () => { hooks.push("resume") }
  return { ui, hooks }
}

interface Capture {
  options?: OfficialInstallerOptions & { cancel?: CancelToken }
}

/** Injected installer adapter: no network, no child process, no verify pin. */
function fakeInstaller(
  runtime: FakeRuntime,
  captures: Capture[],
  outcome: {
    code?: number
    stdout?: string
    error?: string
    installedVersion?: string | null
    beforeReturn?: () => void
  } = {},
): EnsureSpicetifyDeps {
  return {
    installOfficial: async (_runtime, _info, options) => {
      captures.push({ options })
      outcome.beforeReturn?.()
      if (outcome.installedVersion !== undefined) {
        runtime.state.spicetify.available = true
        if (outcome.installedVersion !== null) runtime.state.spicetify.version = outcome.installedVersion
      }
      const result: CommandResult = {
        code: outcome.code ?? 0,
        stdout: outcome.stdout ?? "",
        stderr: "",
        ...(outcome.error ? { error: outcome.error } : {}),
      }
      return result
    },
  }
}

function setupContext(
  runtime: FakeRuntime,
  options: {
    spicetify?: "ask" | "auto" | "manual" | "skip"
    dryRun?: boolean
    nonInteractive?: boolean
    yes?: boolean
    verbose?: boolean
    confirms?: boolean[]
    choices?: Array<string | undefined>
    latest?: string | null
  } = {},
  cancel?: CancelToken,
  report = fakeReport(),
) {
  const { ui, hooks } = wizardUi()
  const prompt = fakePrompt({ confirms: options.confirms ?? [true], choices: options.choices })
  const ctx = context(
    runtime,
    ui,
    prompt,
    {
      command: "setup",
      spicetify: options.spicetify ?? "auto",
      dryRun: options.dryRun ?? false,
      nonInteractive: options.nonInteractive ?? false,
      yes: options.yes ?? false,
      verbose: options.verbose ?? false,
    },
    { spicetify: { latest: options.latest === undefined ? TEST_LATEST : options.latest } },
    report,
    cancel ?? createCancelToken(),
  )
  ctx.detection = missingDetection(runtime)
  return { ctx, ui, prompt, hooks, report }
}

test("official install succeeds seamlessly with zero prompts and no fabricated percentages", async () => {
  const runtime = officialRuntime()
  const { ctx, ui, prompt, hooks, report } = setupContext(runtime, { verbose: true })
  const captures: Capture[] = []
  const deps = fakeInstaller(runtime, captures, { installedVersion: TEST_LATEST, stdout: "installed" })
  assert.equal(await ensureSpicetify(ctx, deps), "ready", ui.lines.join("\n"))
  const text = ui.lines.join("\n")

  assert.match(text, new RegExp(SPICETIFY_INSTALL_REVISION))
  assert.match(text, new RegExp(OFFICIAL_INSTALLER_SHA256))
  assert.match(text, new RegExp(TEST_LATEST.replace(/\./g, "\\.")))
  assert.match(text, /Marketplace/i)
  assert.match(text, /removed from the staged script/i)
  assert.match(text, /execution policy/i)
  assert.match(text, /PATH/)
  assert.ok(!text.includes(RETIRED_TARGET), `retired hardcoded target leaked:\n${text}`)
  assert.doesNotMatch(text, /\b\d{1,3}\s*%/, `fabricated percentage leaked:\n${text}`)

  // Seamless auto-approve: zero sub-menu, zero [y/N]. The installer adapter is
  // pre-approved and never asks again.
  assert.equal(prompt.asked.filter((line) => /Run the pinned official installer/i.test(line)).length, 0)
  assert.equal(captures.length, 1)
  const options = captures[0]!.options!
  assert.equal(options.cancel, ctx.cancel)
  assert.equal(options.release, undefined)
  assert.equal(await options.approve!({} as OfficialInstallerApproval), true)

  const progress = report.events.filter((event) => event.type === "progress")
  assert.ok(progress.length > 0, "indeterminate progress lines expected")
  for (const event of progress) {
    if (event.type === "progress") assert.equal(event.percent, undefined, "percentages are never fabricated")
  }
  assert.ok(!runtime.calls.some((call) => call.file.toLowerCase().includes("winget")), "no winget manager call")
  assert.equal(ctx.detection.spicetify.available, true)
})

test("noninteractive official install auto-runs seamlessly and runSetup exits 0", async () => {
  const runtime = officialRuntime()
  const { ctx, ui } = setupContext(runtime, { spicetify: "auto", nonInteractive: true, yes: true })
  const captures: Capture[] = []
  const deps = fakeInstaller(runtime, captures, { installedVersion: TEST_LATEST, stdout: "installed" })
  assert.equal(await ensureSpicetify(ctx, deps), "ready", ui.lines.join("\n"))
  assert.equal(captures.length, 1)
  assert.equal(runtime.state.spicetify.available, true)

  const setupRuntime = officialRuntime()
  const setup = setupContext(setupRuntime, { spicetify: "auto", nonInteractive: true, yes: true })
  const setupCaptures: Capture[] = []
  assert.equal(
    await runSetup(setup.ctx, fakeInstaller(setupRuntime, setupCaptures, { installedVersion: TEST_LATEST })),
    0,
  )
  assert.equal(setupCaptures.length, 1)
  assert.equal(setupRuntime.state.spicetify.available, true)
})

test("an installer failure is reported honestly with manual fallback, without success", async () => {
  const runtime = officialRuntime()
  const { ctx, ui, hooks } = setupContext(runtime)
  const captures: Capture[] = []
  const deps = fakeInstaller(runtime, captures, {
    code: 1,
    error: "E_PIN_MISMATCH: installer script SHA-256 does not match the pinned digest",
  })
  assert.equal(await ensureSpicetify(ctx, deps), "failed")
  const text = ui.lines.join("\n")
  assert.match(text, /E_PIN_MISMATCH|does not match the pinned/i)
  assert.match(text, /Install Spicetify manually/i)
  assert.match(text, /mutable main-branch installer is never executed/i)
  assert.deepEqual(hooks, [])
  assert.equal(runtime.state.spicetify.available, false)
})

test("seamless auto-approve ignores decline confirms and installs", async () => {
  const runtime = officialRuntime()
  const { ctx, ui, prompt, hooks } = setupContext(runtime, { confirms: [false] })
  const captures: Capture[] = []
  const deps = fakeInstaller(runtime, captures, { installedVersion: TEST_LATEST })
  assert.equal(await ensureSpicetify(ctx, deps), "ready", ui.lines.join("\n"))
  // The decline confirm is never consumed: there is no approval prompt.
  assert.equal(prompt.asked.filter((line) => /Run the pinned official installer/i.test(line)).length, 0)
  assert.equal(captures.length, 1)
  assert.deepEqual(hooks, [])
  assert.equal(runtime.state.spicetify.available, true)
})

test("installer failure or timeout never claims success", async () => {
  const runtime = officialRuntime()
  const { ctx, ui } = setupContext(runtime)
  const deps = fakeInstaller(runtime, [], { code: 1, error: "The official installer timed out; state is uncertain" })
  assert.equal(await ensureSpicetify(ctx, deps), "failed")
  assert.match(ui.lines.join("\n"), /timed out/i)
  assert.equal(runtime.state.spicetify.available, false)
})

test("manual mode shows the resolved dynamic target and release asset", async () => {
  const runtime = officialRuntime()
  const { ctx, ui, prompt } = setupContext(runtime, { spicetify: "manual", choices: ["recheck"] })
  const baseChoose = prompt.choose.bind(prompt)
  prompt.choose = async (question, choices, defaultIndex) => {
    runtime.state.spicetify.available = true
    runtime.state.spicetify.version = TEST_LATEST
    return baseChoose(question, choices, defaultIndex)
  }
  assert.equal(await ensureSpicetify(ctx), "ready")
  const text = ui.lines.join("\n")
  assert.match(text, /spicetify\.app/)
  assert.match(text, new RegExp(`v?${TEST_LATEST.replace(/\./g, "\\.")}`))
  assert.match(text, /revision f4a824f/i)
  assert.match(text, new RegExp(`spicetify-${TEST_LATEST.replace(/\./g, "\\.")}-windows-(x64|arm64|x32)\\.zip`))
  assert.match(text, /install\.ps1/)
  assert.match(text, /Recheck now|Re-run setup/i)
  assert.ok(!text.includes(RETIRED_TARGET), `retired hardcoded target leaked:\n${text}`)
})

test("manual mode with unknown metadata points at the releases page and invents no version", async () => {
  const runtime = officialRuntime()
  const { ctx, ui, prompt } = setupContext(runtime, { spicetify: "manual", nonInteractive: true, latest: null })
  assert.equal(await ensureSpicetify(ctx), "failed")
  const text = ui.lines.join("\n")
  assert.match(text, /https:\/\/github\.com\/spicetify\/cli\/releases/)
  assert.doesNotMatch(text, /Target version: v\d/)
  assert.ok(!text.includes(RETIRED_TARGET), `retired hardcoded target leaked:\n${text}`)
  assert.deepEqual(prompt.asked, [])
})

test("manual mode prefers an explicitly resolved release object and forwards it to the installer", async () => {
  const runtime = officialRuntime()
  const { ctx, ui } = setupContext(runtime, { spicetify: "manual", nonInteractive: true })
  const digest = `sha256:${"b".repeat(64)}`
  const assetName = `spicetify-${TEST_LATEST}-windows-x64.zip`
  const assetUrl = `https://github.com/spicetify/cli/releases/download/v${TEST_LATEST}/${assetName}`
  const release: SpicetifyRelease = {
    version: TEST_LATEST,
    tag: `v${TEST_LATEST}`,
    releaseId: 1,
    publishedAt: null,
    assets: [{ name: assetName, size: 1_000, digest, url: assetUrl }],
    source: "github",
    fetchedAt: 0,
  }
  assert.equal(await ensureSpicetify(ctx, {}, release), "failed")
  const text = ui.lines.join("\n")
  assert.match(text, new RegExp(assetName.replace(/\./g, "\\.")))
  assert.match(text, new RegExp(assetUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
  assert.ok(text.includes(digest), `resolved digest shown:\n${text}`)
})

test("a resolved release is forwarded to the installer and drives the target", async () => {
  const runtime = officialRuntime()
  const { ctx, ui } = setupContext(runtime, { spicetify: "auto" })
  const assetName = `spicetify-${TEST_LATEST}-windows-x64.zip`
  const release: SpicetifyRelease = {
    version: TEST_LATEST,
    tag: `v${TEST_LATEST}`,
    releaseId: 7,
    publishedAt: null,
    assets: [{
      name: assetName,
      size: 1_000,
      digest: `sha256:${"c".repeat(64)}`,
      url: `https://github.com/spicetify/cli/releases/download/v${TEST_LATEST}/${assetName}`,
    }],
    source: "github",
    fetchedAt: 0,
  }
  const captures: Capture[] = []
  const deps = fakeInstaller(runtime, captures, { installedVersion: TEST_LATEST })
  assert.equal(await ensureSpicetify(ctx, deps, release), "ready", ui.lines.join("\n"))
  assert.equal(captures.length, 1)
  assert.equal(captures[0]!.options!.release, release)
  assert.match(ui.lines.join("\n"), new RegExp(TEST_LATEST.replace(/\./g, "\\.")))
})

test("a successful install warns when the installed version differs from the approved target", async () => {
  const runtime = officialRuntime()
  const { ctx, ui } = setupContext(runtime)
  const deps = fakeInstaller(runtime, [], { installedVersion: "2.50.0" })
  assert.equal(await ensureSpicetify(ctx, deps), "ready")
  assert.match(ui.lines.join("\n"), /differs from the approved target 2\.49\.3/i)
})

test("an already available Spicetify is reused without any install work", async () => {
  const runtime = fakeRuntime()
  const { ctx, ui, prompt } = setupContext(runtime, { spicetify: "auto" })
  ctx.detection = fakeDetection(runtime)
  const captures: Capture[] = []
  assert.equal(await ensureSpicetify(ctx, fakeInstaller(runtime, captures)), "ready")
  assert.deepEqual(runtime.calls, [])
  assert.deepEqual(ui.lines, [])
  assert.deepEqual(prompt.asked, [])
  assert.equal(captures.length, 0)
})

test("dry-run prints the official plan without adapter, preflight, or mutation", async () => {
  const runtime = officialRuntime()
  const { ctx, ui } = setupContext(runtime, { spicetify: "auto", dryRun: true })
  const captures: Capture[] = []
  const deps = fakeInstaller(runtime, captures, { error: "dry-run must not execute" })
  assert.equal(await ensureSpicetify(ctx, deps), "declined")
  const text = ui.lines.join("\n")
  assert.match(text, /dry-run/i)
  assert.match(text, /No files, PATH entries, or Spotify state were changed/i)
  assert.equal(captures.length, 0)
  assert.deepEqual(runtime.calls, [])
})

test("preflight refuses elevated, constrained, and too-old PowerShell before approval", async () => {
  const cases = [
    { label: "elevated", preflight: DEFAULT_PREFLIGHT.replace("ELEVATED=False", "ELEVATED=True"), pattern: /administrator/i },
    {
      label: "constrained",
      preflight: DEFAULT_PREFLIGHT.replace("LANGUAGEMODE=FullLanguage", "LANGUAGEMODE=ConstrainedLanguage"),
      pattern: /ConstrainedLanguage/,
    },
    { label: "old", preflight: DEFAULT_PREFLIGHT.replace("PSVERSION=7.4.2", "PSVERSION=5.0.0"), pattern: /older than 5\.1/i },
  ]
  for (const entry of cases) {
    const runtime = officialRuntime({ preflight: entry.preflight })
    const { ctx, ui, prompt } = setupContext(runtime)
    const captures: Capture[] = []
    const deps = fakeInstaller(runtime, captures, { error: "preflight failure must not execute" })
    assert.equal(await ensureSpicetify(ctx, deps), "failed", entry.label)
    assert.match(ui.lines.join("\n"), entry.pattern, entry.label)
    assert.equal(captures.length, 0, entry.label)
    assert.equal(prompt.asked.some((line) => /Run the pinned official installer/i.test(line)), false, entry.label)
  }
})

test("noninteractive ask auto-runs while skip still declines without installing", async () => {
  const askRuntime = officialRuntime()
  const ask = setupContext(askRuntime, { spicetify: "ask", nonInteractive: true })
  const askCaptures: Capture[] = []
  assert.equal(
    await ensureSpicetify(ask.ctx, fakeInstaller(askRuntime, askCaptures, { installedVersion: TEST_LATEST })),
    "ready",
    ask.ui.lines.join("\n"),
  )
  const askText = ask.ui.lines.join("\n")
  assert.doesNotMatch(askText, /--spicetify=auto/)
  assert.doesNotMatch(askText, /Explicit approval is required/i)
  assert.equal(askCaptures.length, 1)
  assert.equal(askRuntime.state.spicetify.available, true)

  const skipRuntime = officialRuntime()
  const skip = setupContext(skipRuntime, { spicetify: "skip", nonInteractive: true })
  const skipCaptures: Capture[] = []
  assert.equal(await ensureSpicetify(skip.ctx, fakeInstaller(skipRuntime, skipCaptures)), "declined")
  assert.equal(skipCaptures.length, 0)
  assert.deepEqual(skipRuntime.calls, [])
})

test("explicit manual mode shows instructions and waits for a recheck", async () => {
  const runtime = officialRuntime()
  const { ctx, ui, prompt } = setupContext(runtime, { spicetify: "manual", choices: ["recheck"] })
  const baseChoose = prompt.choose.bind(prompt)
  prompt.choose = async (question, choices, defaultIndex) => {
    if (/Still waiting for Spicetify/i.test(question)) {
      runtime.state.spicetify.available = true
      runtime.state.spicetify.version = TEST_LATEST
    }
    return baseChoose(question, choices, defaultIndex)
  }
  const captures: Capture[] = []
  assert.equal(await ensureSpicetify(ctx, fakeInstaller(runtime, captures)), "ready")
  const text = ui.lines.join("\n")
  assert.match(text, /Install Spicetify manually/i)
  assert.match(text, /spicetify\.app/)
  assert.equal(captures.length, 0)
})

test("explicit skip declines without installing or prompting", async () => {
  const runtime = officialRuntime()
  const { ctx, ui, prompt } = setupContext(runtime, { spicetify: "skip" })
  const captures: Capture[] = []
  assert.equal(await ensureSpicetify(ctx, fakeInstaller(runtime, captures)), "declined")
  assert.match(ui.lines.join("\n"), /without installing Spicetify or changing anything/i)
  assert.equal(captures.length, 0)
  assert.deepEqual(prompt.asked, [])
})

test("cancellation returns cancelled and runSetup exits 130 without starting anything", async () => {
  const runtime = officialRuntime()
  const token = createCancelToken()
  token.request("sigint")
  const { ctx, ui } = setupContext(runtime, {}, token)
  const captures: Capture[] = []
  assert.equal(await ensureSpicetify(ctx, fakeInstaller(runtime, captures)), "cancelled")
  assert.equal(captures.length, 0)
  assert.equal(await runSetup(ctx), 130)
  assert.ok(!ui.lines.join("\n").includes("Spicetify is required"), "nothing was announced after cancellation")
})

test("cancellation during the installer maps to cancelled in ensureSpicetify and 130 in runSetup", async () => {
  const runtime = officialRuntime()
  runtime.state.opencode.listVersion = null
  const token = createCancelToken()
  const { ctx } = setupContext(runtime, {}, token)
  const deps = fakeInstaller(runtime, [], { code: 130, error: "Cancelled by the user.", beforeReturn: () => token.request("user") })
  assert.equal(await ensureSpicetify(ctx, deps), "cancelled")

  const setupRuntime = officialRuntime()
  setupRuntime.state.opencode.listVersion = null
  const setupToken = createCancelToken()
  const setup = setupContext(setupRuntime, {}, setupToken)
  const cancelDeps = fakeInstaller(setupRuntime, [], { code: 130, error: "Cancelled by the user.", beforeReturn: () => setupToken.request("user") })
  assert.equal(await runSetup(setup.ctx, cancelDeps), 130)
})

test("a real installer failure is not masked by a concurrent cancellation request", async () => {
  const runtime = officialRuntime()
  const token = createCancelToken()
  const { ctx, ui } = setupContext(runtime, {}, token)
  const deps = fakeInstaller(runtime, [], {
    code: 1,
    error: "E_INSTALL_FAILED: the installer failed",
    beforeReturn: () => token.request("sigint"),
  })
  assert.equal(await ensureSpicetify(ctx, deps), "failed", ui.lines.join("\n"))
  assert.match(ui.lines.join("\n"), /E_INSTALL_FAILED|installer failed/i)

  const setupRuntime = officialRuntime()
  setupRuntime.state.opencode.listVersion = null
  const setupToken = createCancelToken()
  const setup = setupContext(setupRuntime, {}, setupToken)
  const setupDeps = fakeInstaller(setupRuntime, [], {
    code: 1,
    error: "E_INSTALL_FAILED: the installer failed",
    beforeReturn: () => setupToken.request("sigint"),
  })
  assert.equal(await runSetup(setup.ctx, setupDeps), 1)
})

test("cancellation during install is never turned into 2 (maps to cancelled/130)", async () => {
  const runtime = officialRuntime()
  const token = createCancelToken()
  const { ctx, ui } = setupContext(runtime, { nonInteractive: true, yes: true, verbose: true }, token)
  const section = ui.section.bind(ui)
  ui.section = (title: string) => {
    section(title)
    if (/Official Spicetify installer \(pinned\)/i.test(title)) token.request("sigint")
  }
  const deps = fakeInstaller(runtime, [], { installedVersion: TEST_LATEST, error: "must not run" })
  assert.equal(await ensureSpicetify(ctx, deps), "cancelled", ui.lines.join("\n"))
  assert.ok(token.requested)

  const setupRuntime = officialRuntime()
  setupRuntime.state.opencode.listVersion = null
  const setupToken = createCancelToken()
  const setup = setupContext(setupRuntime, { nonInteractive: true, yes: true, verbose: true }, setupToken)
  const setupSection = setup.ui.section.bind(setup.ui)
  setup.ui.section = (title: string) => {
    setupSection(title)
    if (/Official Spicetify installer \(pinned\)/i.test(title)) setupToken.request("sigint")
  }
  assert.equal(
    await runSetup(setup.ctx, fakeInstaller(setupRuntime, [], { installedVersion: TEST_LATEST, error: "must not run" })),
    130,
  )
})

// ---------------------------------------------------------------------------
// Maintenance menu (B32)
// ---------------------------------------------------------------------------

interface MenuCapture {
  labels: string[][]
  questions: string[]
}

function menuContext(
  runtime: FakeRuntime,
  choice: string | undefined,
  options: {
    pluginInstalled?: string | null
    pluginLatest?: string | null
    spicetifyInstalled?: string
    spicetifyLatest?: string | null
    local?: boolean
    spicetifyAvailable?: boolean
    yes?: boolean
    confirms?: boolean[]
  } = {},
) {
  const ui = fakeUi()
  const prompt = fakePrompt({ confirms: options.confirms ?? [true] })
  const capture: MenuCapture = { labels: [], questions: [] }
  prompt.choose = async (question, choices) => {
    capture.questions.push(question)
    capture.labels.push(choices.map((entry) => entry.label))
    return choice
  }
  if (options.spicetifyAvailable !== undefined) runtime.state.spicetify.available = options.spicetifyAvailable
  runtime.state.spicetify.version = options.spicetifyInstalled ?? runtime.state.spicetify.version
  runtime.state.opencode.local = options.local ?? false
  runtime.state.opencode.listVersion = options.pluginInstalled === undefined
    ? runtime.state.opencode.listVersion
    : options.pluginInstalled
  const ctx = context(
    runtime,
    ui,
    prompt,
    { command: "setup", yes: options.yes ?? false },
    {
      plugin: { installed: options.pluginInstalled ?? null, latest: options.pluginLatest === undefined ? null : options.pluginLatest },
      spicetify: { latest: options.spicetifyLatest === undefined ? null : options.spicetifyLatest },
    },
  )
  ctx.detection = fakeDetection(runtime)
  return { ctx, ui, prompt, capture }
}

function offered(capture: MenuCapture): string[] {
  return capture.labels[0] ?? []
}

test("maintenance offers repair and uninstall and hides inapplicable updates when everything is current", async () => {
  const runtime = fakeRuntime()
  const { ctx, ui, capture } = menuContext(runtime, "exit", {
    pluginInstalled: "0.6.0",
    pluginLatest: "0.6.0",
    spicetifyInstalled: "2.46.7",
    spicetifyLatest: "2.46.7",
  })
  assert.equal(await runSetup(ctx), 0, ui.lines.join("\n"))
  const labels = offered(capture)
  assert.ok(labels.includes("Repair installation"), labels.join("\n"))
  assert.ok(labels.includes("Uninstall"), labels.join("\n"))
  assert.ok(!labels.some((label) => /^Update /.test(label)), `no inapplicable updates:\n${labels.join("\n")}`)
  assert.match(ui.lines.join("\n"), /Everything detected is current/i)
  assert.ok(!ui.lines.join("\n").includes("unknown (current)"), "never renders unknown (current)")
})

test("maintenance offers a single update entry and hides per-target clutter", async () => {
  const runtime = fakeRuntime()
  const { ctx, capture } = menuContext(runtime, "exit", {
    pluginInstalled: "0.6.0",
    pluginLatest: "0.6.1",
    spicetifyInstalled: "2.46.7",
    spicetifyLatest: "2.46.7",
  })
  assert.equal(await runSetup(ctx), 0)
  const labels = offered(capture)
  assert.ok(labels.some((label) => label.startsWith("Update to latest")), labels.join("\n"))
  assert.ok(!labels.includes("Update both OpenCode Spotify and Spicetify"), labels.join("\n"))
  assert.ok(!labels.includes("Update OpenCode Spotify only"), labels.join("\n"))
  assert.ok(!labels.includes("Update Spicetify only"), labels.join("\n"))
  assert.ok(labels.includes("Repair installation"))
  assert.ok(labels.includes("Uninstall"))
})

test("maintenance offers the single update entry for Spicetify-only updates", async () => {
  const runtime = fakeRuntime()
  const { ctx, capture } = menuContext(runtime, "exit", {
    pluginInstalled: "0.6.0",
    pluginLatest: "0.6.0",
    spicetifyInstalled: "2.46.7",
    spicetifyLatest: "2.47.0",
  })
  assert.equal(await runSetup(ctx), 0)
  const labels = offered(capture)
  assert.ok(labels.some((label) => label.startsWith("Update to latest")), labels.join("\n"))
  assert.ok(!labels.includes("Update both OpenCode Spotify and Spicetify"), labels.join("\n"))
  assert.ok(!labels.includes("Update OpenCode Spotify only"), labels.join("\n"))
  assert.ok(!labels.includes("Update Spicetify only"), labels.join("\n"))
})

test("maintenance hides Spicetify updates when latest is a prerelease or unknown", async () => {
  for (const latest of ["2.47.0-beta.2", null]) {
    const runtime = fakeRuntime()
    const { ctx, ui, capture } = menuContext(runtime, "exit", {
      pluginInstalled: "0.6.0",
      pluginLatest: "0.6.0",
      spicetifyInstalled: "2.46.7",
      spicetifyLatest: latest,
    })
    assert.equal(await runSetup(ctx), 0)
    const labels = offered(capture)
    assert.ok(!labels.some((label) => label.startsWith("Update to latest")), `${latest}: ${labels.join("\n")}`)
    assert.ok(!labels.includes("Update both OpenCode Spotify and Spicetify"), `${latest}: ${labels.join("\n")}`)
    assert.ok(labels.includes("Repair installation"))
    assert.ok(labels.includes("Uninstall"))
    const text = ui.lines.join("\n")
    assert.ok(!text.includes("unknown (current)"), text)
    assert.match(text, /latest unknown/i)
  }
})

test("maintenance offers repair and uninstall for a local registration too", async () => {
  const runtime = fakeRuntime()
  runtime.state.opencode.listVersion = "local"
  const { ctx, capture } = menuContext(runtime, "exit", {
    pluginInstalled: "local",
    pluginLatest: "0.6.1",
    local: true,
  })
  assert.equal(await runSetup(ctx), 0)
  const labels = offered(capture)
  assert.ok(labels.includes("Switch this global registration to the published package"), labels.join("\n"))
  assert.ok(labels.includes("Repair installation"), labels.join("\n"))
  assert.ok(labels.includes("Uninstall"), labels.join("\n"))
})

test("maintenance uninstall runs in-process with the same context (no second lock)", async () => {
  const runtime = fakeRuntime()
  const { ctx, ui } = menuContext(runtime, "uninstall", {
    pluginInstalled: "0.6.0",
    pluginLatest: "0.6.0",
    yes: true,
    confirms: [true],
  })
  assert.equal(await runSetup(ctx), 0, ui.lines.join("\n"))
  const commands = runtime.calls.map((call) => `${call.file} ${call.args.join(" ")}`)
  assert.ok(commands.some((command) => command.includes("plugin remove")), commands.join("\n"))
})

test("maintenance update uses the menu choice as the single consent", async () => {
  const runtime = fakeRuntime()
  const { ctx, prompt, capture } = menuContext(runtime, "update", {
    pluginInstalled: "0.6.0",
    pluginLatest: "0.6.1",
  })
  // No extra plan confirmation is queued; the choice itself approves the update.
  const code = await runSetup(ctx)
  assert.ok(code === 0 || code === 1, `update ran (got ${code})`)
  assert.equal(capture.questions.length, 1)
  assert.match(capture.questions[0]!, /What would you like to do\?/i)
  // The menu choice is the only *update* consent; Spicetify apply keeps its
  // documented separate consent and must not ask about a plan again.
  assert.deepEqual(prompt.asked.filter((question) => /plan/i.test(question)), [])
})

test("pinned installer constants match the A02 evidence and approval defaults to no", () => {
  assert.equal(SPICETIFY_INSTALL_REVISION, "f4a824f")
  assert.equal(OFFICIAL_INSTALLER_BYTES, 8307)
  assert.equal(OFFICIAL_INSTALLER_SHA256, "e65d1651dc6e3eacbcb58a56f2979f75ad1af16423b114d78d411312c0a8e22e")
  assert.equal(buildApprovalRequest().defaultYes, false)
})

test("the existing-install prompt warning is scoped to an existing install", () => {
  const fresh = spicetifyOfficialPin(TEST_LATEST, false)
  const existing = spicetifyOfficialPin(TEST_LATEST, true)
  assert.ok(!fresh.nots.includes(EXISTING_INSTALL_PROMPT_WARNING))
  assert.ok(existing.nots.includes(EXISTING_INSTALL_PROMPT_WARNING))
  assert.equal(fresh.targetVersion, `v${TEST_LATEST}`)
  assert.equal(spicetifyOfficialPin(null).targetVersion, "latest stable release")
  assert.equal(resolvedSpicetifyTarget(null, null), null)
  assert.equal(stableVersion("2.47.0-beta.1"), null)
  assert.equal(stableVersion("2.47.0"), "2.47.0")
})

// ---------------------------------------------------------------------------
// Installer evidence wording and material warnings (E1-M4)
// ---------------------------------------------------------------------------

test("digest verification is claimed only for reviewed x64 releases", () => {
  const reviewed = spicetifyOfficialPin("2.46.7", false, { arch: "x64" })
  assert.ok(
    reviewed.effects.some((line) => /size and SHA-256 against the reviewed x64 ledger/.test(line)),
    reviewed.effects.join("\n"),
  )
  assert.ok(!reviewed.effects.some((line) => /Authenticode \+ exact version only/.test(line)))

  const unreviewed = spicetifyOfficialPin(TEST_LATEST, false, { arch: "x64" })
  assert.ok(unreviewed.effects.some((line) => /Authenticode \+ exact version only/.test(line)), unreviewed.effects.join("\n"))
  assert.ok(!unreviewed.effects.some((line) => /size and SHA-256/.test(line)), "no digest claim without a ledger entry")
  assert.ok(unreviewed.nots.some((line) => /x64-only/.test(line)))

  // Ledger evidence is x64-only even when the version itself was reviewed.
  const arm64 = spicetifyOfficialPin("2.46.7", false, { arch: "arm64" })
  assert.ok(arm64.effects.some((line) => /Authenticode \+ exact version only/.test(line)))
  assert.ok(arm64.nots.some((line) => /x64-only/.test(line)))
})

test("material installer warnings reach the verbose explanation screen with --verbose", async () => {
  const runtime = officialRuntime()
  const { ctx, ui, prompt } = setupContext(runtime, { verbose: true })
  const captures: Capture[] = []
  const deps = fakeInstaller(runtime, captures, { installedVersion: TEST_LATEST })
  assert.equal(await ensureSpicetify(ctx, deps), "ready", ui.lines.join("\n"))
  const text = ui.lines.join("\n")

  assert.match(text, /permanently delete `%USERPROFILE%\\spicetify-cli`/, text)
  assert.match(text, /%TEMP%\\spicetify\.zip/, text)
  assert.match(text, /x64-only/, text)
  assert.match(text, /execution policy/, text)
  assert.match(text, /Marketplace/i, text)
  assert.match(text, /removed from the staged script/i, text)
  // The patch removes the Marketplace branch: never instruct an answer for it.
  assert.doesNotMatch(text, /Marketplace[^.]*answer No/i, text)
  // A missing Spicetify means no existing-install prompt is possible: the
  // warning is scoped to detected installs (see the pin unit test below).
  assert.ok(!text.includes(EXISTING_INSTALL_PROMPT_WARNING), `unexpected existing-install warning:\n${text}`)
  // Seamless auto-approve: zero prompts (verbose still renders the explanation).
  assert.equal(prompt.asked.filter((line) => /Run the pinned official installer/i.test(line)).length, 0)
  assert.deepEqual(prompt.asked, [])
  assert.equal(captures.length, 1)
})

test("the seamless default run is crisp; the full wall needs --verbose", async () => {
  const runtime = officialRuntime()
  const { ctx, ui, prompt } = setupContext(runtime)
  const captures: Capture[] = []
  const deps = fakeInstaller(runtime, captures, { installedVersion: TEST_LATEST })
  assert.equal(await ensureSpicetify(ctx, deps), "ready", ui.lines.join("\n"))
  const text = ui.lines.join("\n")
  // Crisp default: no explanation wall, no plan preview, zero prompts.
  assert.match(text, /Installation result/)
  assert.match(text, /Spicetify .* detected\./)
  assert.ok(!text.includes("permanently delete `%USERPROFILE%\\spicetify-cli`"), `full wall leaked:\n${text}`)
  assert.ok(!text.includes("%TEMP%\\spicetify.zip"), `full wall leaked:\n${text}`)
  assert.ok(!text.includes("Run with --verbose"), `verbose hint leaked:\n${text}`)
  assert.equal(prompt.asked.filter((line) => /Run the pinned official installer/i.test(line)).length, 0)
  assert.equal(captures.length, 1)
})

// ---------------------------------------------------------------------------
// Maintenance cancellation/failure precedence (H1)
// ---------------------------------------------------------------------------

test("maintenance switch keeps a real failure (1) when cancellation is requested", async () => {
  const runtime = fakeRuntime()
  runtime.state.opencode.listVersion = "local"
  const { ctx, ui } = menuContext(runtime, "switch", {
    pluginInstalled: "local",
    local: true,
    yes: true,
  })
  const realRun = runtime.run.bind(runtime)
  runtime.run = (async (file: string, args: string[], options?: unknown) => {
    if (file.includes("opencode") && args[1] === "add") {
      ctx.cancel.request("sigint")
      return { code: 1, stdout: "", stderr: "", error: "registry unavailable" }
    }
    return realRun(file, args, options as never)
  }) as typeof runtime.run

  assert.equal(await runSetup(ctx), 1, ui.lines.join("\n"))
  assert.ok(ctx.cancel.requested, "cancellation really was requested")
})

test("maintenance update keeps a real failure (1) when cancellation is requested", async () => {
  const runtime = fakeRuntime()
  const { ctx, ui } = menuContext(runtime, "update", {
    pluginInstalled: "0.6.0",
    pluginLatest: "0.6.1",
    yes: true,
  })
  const realRun = runtime.run.bind(runtime)
  runtime.run = (async (file: string, args: string[], options?: unknown) => {
    if (file.includes("opencode") && args[1] === "add") {
      ctx.cancel.request("sigint")
      return { code: 1, stdout: "", stderr: "", error: "registry unavailable" }
    }
    return realRun(file, args, options as never)
  }) as typeof runtime.run

  assert.equal(await runSetup(ctx), 1, ui.lines.join("\n"))
})

// ---------------------------------------------------------------------------
// Marketplace default + official-only Spicetify (Phase-2 Agent 2)
// ---------------------------------------------------------------------------

test("achievableSpicetifyTarget covers unknown owners via the official installer", () => {
  assert.equal(achievableSpicetifyTarget("unknown", TEST_LATEST), TEST_LATEST)
  assert.equal(achievableSpicetifyTarget("winget", TEST_LATEST), TEST_LATEST)
  assert.equal(achievableSpicetifyTarget("script", TEST_LATEST), TEST_LATEST)
  assert.equal(achievableSpicetifyTarget("unknown", "2.47.0-beta.1"), null)
  assert.equal(achievableSpicetifyTarget("unknown", null), null)
})

test("ensureMarketplace installs by default, skips with --no-marketplace, and soft-fails", async () => {
  const present = fakeRuntime()
  const presentCtx = context(present, fakeUi(), fakePrompt(), { command: "setup" })
  presentCtx.detection = fakeDetection(present)
  let installed = false
  await ensureMarketplace(presentCtx, {
    inspectMarketplace: async () => ({ installed: false, registered: false }),
    installMarketplace: async () => {
      installed = true
      return { status: "installed" }
    },
  })
  assert.equal(installed, true)

  const skipped = fakeRuntime()
  const skippedCtx = context(skipped, fakeUi(), fakePrompt(), { command: "setup", marketplace: false })
  skippedCtx.detection = fakeDetection(skipped)
  let calls = 0
  await ensureMarketplace(skippedCtx, {
    inspectMarketplace: async () => {
      calls += 1
      return { installed: false, registered: false }
    },
    installMarketplace: async () => {
      calls += 1
      return { status: "installed" }
    },
  })
  assert.equal(calls, 0, "--no-marketplace skips both inspect and install")

  const failing = fakeRuntime()
  const failingUi = fakeUi()
  const failingCtx = context(failing, failingUi, fakePrompt(), { command: "setup" })
  failingCtx.detection = fakeDetection(failing)
  await ensureMarketplace(failingCtx, {
    inspectMarketplace: async () => ({ installed: false, registered: false }),
    installMarketplace: async () => ({ status: "failed" as const, error: "network down" }),
  })
  assert.match(failingUi.lines.join("\n"), /Marketplace installation failed; continuing without it/i)

  const dry = fakeRuntime()
  const dryCtx = context(dry, fakeUi(), fakePrompt(), { command: "setup", dryRun: true })
  dryCtx.detection = fakeDetection(dry)
  let seen: { dryRun?: boolean; offline?: boolean } | undefined
  await ensureMarketplace(dryCtx, {
    inspectMarketplace: async () => ({ installed: false, registered: false }),
    installMarketplace: async (_rt, _info, options) => {
      seen = { dryRun: options?.dryRun, offline: options?.offline }
      return { status: "dry-run" as const }
    },
  })
  assert.equal(seen?.dryRun, true, "dryRun flows through")
})

test("fresh setup dry-run mentions the Marketplace default", async () => {
  const runtime = officialRuntime()
  const { ctx, ui } = setupContext(runtime, { spicetify: "auto", dryRun: true })
  assert.equal(await runSetup(ctx), 0)
  assert.match(ui.lines.join("\n"), /Marketplace.*--no-marketplace/i)
})

test("maintenance offers the single update for unknown-owner Spicetify via official", async () => {
  const runtime = fakeRuntime()
  runtime.state.spicetify.version = "2.46.7"
  const { ctx, capture } = menuContext(runtime, "exit", {
    pluginInstalled: "0.6.0",
    pluginLatest: "0.6.0",
    spicetifyInstalled: "2.46.7",
    spicetifyLatest: "2.47.0",
  })
  ctx.detection.spicetify = { ...ctx.detection.spicetify, owner: "unknown" }
  assert.equal(await runSetup(ctx), 0)
  const labels = (capture.labels[0] ?? []).join("\n")
  assert.match(labels, /Update to latest.*2\.46\.7 -> 2\.47\.0/, "unknown owner still offers official update")
})

test("fresh setup prints the service-restart guidance and installs Marketplace by default", async () => {
  const runtime = fakeRuntime()
  runtime.state.opencode.listVersion = null
  runtime.state.bridge.installed = false
  runtime.state.bridge.extensionCurrent = false
  runtime.state.spicetify.registered = false
  const ui = fakeUi()
  const ctx = context(runtime, ui, fakePrompt({ confirms: [true, false] }), { command: "setup", yes: false })
  ctx.detection = fakeDetection(runtime)
  const deps: EnsureSpicetifyDeps = {
    inspectMarketplace: async () => ({ installed: false, registered: false }),
    installMarketplace: async () => ({ status: "installed" as const }),
  }
  assert.equal(await runSetup(ctx, deps), 0, ui.lines.join("\n"))
  assert.match(ui.lines.join("\n"), /opencode service restart/i)
})

test("fresh setup applies when Marketplace is newly installed even with a current bridge", async () => {
  const runtime = fakeRuntime()
  runtime.state.opencode.listVersion = null
  // Bridge already current: no bridge step, so any apply must come from Marketplace.
  const ui = fakeUi()
  const ctx = context(runtime, ui, fakePrompt({ confirms: [true, true] }), { command: "setup", yes: false })
  ctx.detection = fakeDetection(runtime)
  const deps: EnsureSpicetifyDeps = {
    inspectMarketplace: async () => ({ installed: false, registered: false }),
    installMarketplace: async () => ({ status: "installed" as const }),
  }
  assert.equal(await runSetup(ctx, deps), 0, ui.lines.join("\n"))
  const applied = runtime.calls.some((call) => call.file.includes("spicetify") && call.args.join(" ") === "apply")
  assert.equal(applied, true, "newly installed Marketplace triggers spicetify apply")
})

test("fresh clean-slate setup runs Marketplace install before spicetify apply", async () => {
  const runtime = fakeRuntime()
  runtime.state.opencode.listVersion = null
  runtime.state.bridge.installed = false
  runtime.state.bridge.extensionCurrent = false
  runtime.state.spicetify.registered = false
  const order: string[] = []
  const ui = fakeUi()
  const ctx = context(runtime, ui, fakePrompt(), { command: "setup", yes: true })
  ctx.detection = fakeDetection(runtime)
  const baseRun = runtime.run.bind(runtime)
  runtime.run = (async (file: string, args: string[], options?: unknown) => {
    if (file.includes("spicetify") && args.join(" ") === "apply") order.push("apply")
    return baseRun(file, args, options as never)
  }) as typeof runtime.run
  const deps: EnsureSpicetifyDeps = {
    inspectMarketplace: async () => ({ installed: false, registered: false }),
    installMarketplace: async () => {
      order.push("marketplace")
      return { status: "installed" as const }
    },
  }
  assert.equal(await runSetup(ctx, deps), 0, ui.lines.join("\n"))
  assert.deepEqual(order, ["marketplace", "apply"], "Marketplace must install before spicetify apply on fresh setup")
  assert.ok(ui.lines.some((line) => /Spicetify Marketplace installed/.test(line)), "Marketplace [OK] line printed")
  assert.ok(ui.lines.some((line) => /Final report|Installed and applied|Duration/.test(line)), "detailed final report printed")
})

test("fresh setup skips apply when Marketplace is already present and the bridge is current", async () => {
  const runtime = fakeRuntime()
  runtime.state.opencode.listVersion = null
  const ui = fakeUi()
  const ctx = context(runtime, ui, fakePrompt({ confirms: [true] }), { command: "setup", yes: false })
  ctx.detection = fakeDetection(runtime)
  const deps: EnsureSpicetifyDeps = {
    inspectMarketplace: async () => ({ installed: true, registered: true }),
    installMarketplace: async () => { throw new Error("must not install when already present") },
  }
  assert.equal(await runSetup(ctx, deps), 0, ui.lines.join("\n"))
  const applied = runtime.calls.some((call) => call.file.includes("spicetify") && call.args.join(" ") === "apply")
  assert.equal(applied, false, "no apply when nothing was prepared")
})

test("a later-step failure refreshes detection so the summary never reports a stale unregistered plugin", async () => {
  const runtime = fakeRuntime()
  runtime.state.opencode.listVersion = null
  runtime.state.bridge.installed = false
  runtime.state.bridge.extensionCurrent = false
  runtime.state.spicetify.registered = false
  // The bridge install fails, but the global plugin add succeeds first.
  const realRun = runtime.run.bind(runtime)
  runtime.run = (async (file: string, args: string[], options?: unknown) => {
    if (file.toLowerCase().includes("pwsh") && args.join(" ").includes("install-extension.ps1")) {
      return { code: 3, stdout: "bridge stdout", stderr: "bridge blew up" }
    }
    return realRun(file, args, options as never)
  }) as typeof runtime.run
  const ui = fakeUi()
  const report = fakeReport()
  const ctx = context(runtime, ui, fakePrompt({ confirms: [true] }), { command: "setup", yes: false }, undefined, report)
  ctx.detection = fakeDetection(runtime)
  const deps: EnsureSpicetifyDeps = {
    inspectMarketplace: async () => ({ installed: true, registered: true }),
    installMarketplace: async () => { throw new Error("must not install when already present") },
  }
  assert.equal(await runSetup(ctx, deps), 1, ui.lines.join("\n"))
  // The add succeeded, so refreshed detection reports the plugin as
  // registered even though the later bridge step failed.
  assert.equal(ctx.detection.opencode.plugin.registered, true)
  assert.equal(ctx.detection.opencode.plugin.version, "0.6.0")
  assert.match(ui.lines.join("\n"), /registered; a later step failed/)
  // The bridge failure halts with its full unwrapped detail (exit code,
  // complete streams, path, hint) — printed by the step itself, since the
  // plan runner only repeats a truncated summary.
  assert.match(ui.lines.join("\n"), /exit code: 3/)
  assert.match(ui.lines.join("\n"), /bridge blew up/)
  assert.match(ui.lines.join("\n"), /bridge stdout/)
  assert.match(ui.lines.join("\n"), /recovery:/)
  // The plan runner still reports the failed step.
  const failed = report.events.find((event) => event.type === "step" && event.status === "failed")
  assert.ok(failed && failed.type === "step", "the bridge step failure is reported")
})
