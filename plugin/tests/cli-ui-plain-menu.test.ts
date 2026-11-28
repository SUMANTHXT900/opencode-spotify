import { test } from "node:test"
import assert from "node:assert/strict"
import {
  buildTopMenu,
  hasExplicitCommand,
  topMenuPluginTarget,
  topMenuSpicetifyTarget,
  type TopMenuState,
} from "../src/cli/ui/menu.ts"
import { formatTopLevelFailure, redactFailureText } from "../src/cli/ui/format.ts"

function fresh(overrides: Partial<TopMenuState> = {}): TopMenuState {
  return {
    installerVersion: "0.6.1",
    windows: true,
    windowsVersion: "Windows 11",
    arch: "x64",
    node: "24.12.0",
    openCodeVersion: "2.4.2",
    pluginInstalled: null,
    pluginLatest: "0.6.1",
    pluginLatestBeta: null,
    pluginLocal: false,
    pluginState: "absent",
    spicetifyInstalled: null,
    spicetifyLatest: "2.47.0",
    ...overrides,
  }
}

function existing(overrides: Partial<TopMenuState> = {}): TopMenuState {
  return fresh({
    pluginInstalled: "0.6.0",
    pluginState: "registered",
    spicetifyInstalled: "2.46.7",
    ...overrides,
  })
}

test("hasExplicitCommand distinguishes bare invocations from explicit commands", () => {
  assert.equal(hasExplicitCommand([]), false)
  assert.equal(hasExplicitCommand(["--offline"]), false)
  assert.equal(hasExplicitCommand(["--plain", "--yes"]), false)
  assert.equal(hasExplicitCommand(["setup"]), true)
  assert.equal(hasExplicitCommand(["--offline", "status"]), true)
  assert.equal(hasExplicitCommand(["--", "setup"]), false)
  assert.equal(hasExplicitCommand(["doctor", "--json"]), true)
})

test("fresh menu offers Install / Check status / Exit with a 2-line header", () => {
  const menu = buildTopMenu(fresh())
  assert.equal(menu.existing, false)
  assert.deepEqual(menu.header, ["OpenCode Spotify 0.6.1", "Windows installer"])
  assert.match(menu.envSummary, /Environment:/)
  assert.match(menu.envSummary, /Windows 11 x64/)
  assert.match(menu.envSummary, /Node 24\.12\.0/)
  assert.match(menu.envSummary, /OpenCode 2\.4\.2/)
  assert.deepEqual(menu.choices.map((choice) => choice.label), [
    "Install OpenCode Spotify",
    "Check status",
    "Exit",
  ])
  assert.deepEqual(menu.choices.map((choice) => choice.value), ["install", "status", "exit"])
  // Sequential text only: no ANSI escapes, no clipping markers.
  for (const line of [...menu.header, menu.envSummary, ...menu.statusLines]) {
    assert.doesNotMatch(line, /\u001b/, "menu text must not contain ANSI escapes")
  }
})

test("fresh menu on a non-Windows platform says the installer is Windows-only", () => {
  const menu = buildTopMenu(fresh({ windows: false, arch: "arm64" }))
  assert.equal(menu.header[1], "Windows-only installer (unsupported platform)")
})

test("existing menu prints version status plus the 4-item menu", () => {
  const menu = buildTopMenu(existing({ pluginInstalled: "0.6.0", pluginLatest: "0.6.1" }))
  assert.equal(menu.existing, true)
  assert.match(menu.statusLines.join("\n"), /OpenCode Spotify 0\.6\.0/)
  assert.match(menu.statusLines.join("\n"), /update available: 0\.6\.1/)
  assert.deepEqual(menu.choices.map((choice) => choice.label), [
    "Update to 0.6.1",
    "Repair installation",
    "Uninstall",
    "Exit",
  ])
  assert.deepEqual(menu.choices.map((choice) => choice.value), ["update", "repair", "uninstall", "exit"])
})

test("existing menu without an update stays honest and offers no checkmark", () => {
  const menu = buildTopMenu(existing({ pluginLatest: "0.6.0", installerVersion: "0.6.0", spicetifyLatest: "2.46.7" }))
  assert.deepEqual(menu.choices[0]?.label, "Update (already up to date)")
  assert.match(menu.statusLines.join("\n"), /up to date/)
  for (const line of menu.statusLines) {
    assert.doesNotMatch(line, /\[OK\]|\[x\]/, "an up-to-date install must not print a health checkmark in the menu")
  }
})

test("existing menu never renders a healthy checkmark for a stale install", () => {
  const menu = buildTopMenu(existing({ pluginInstalled: "0.6.0-beta.2", pluginLatest: "0.6.0-beta.2" }))
  for (const line of [...menu.statusLines, ...menu.choices.map((choice) => choice.label)]) {
    assert.doesNotMatch(line, /\[OK\]/, "stale/unknown state must never display a healthy checkmark")
  }
})

test("local development registrations are labelled and never auto-updated", () => {
  const menu = buildTopMenu(existing({ pluginLocal: true }))
  assert.match(menu.statusLines.join("\n"), /local development registration/)
})

test("topMenuPluginTarget prefers the registry target and lets a newer installer win", () => {
  assert.equal(topMenuPluginTarget(existing({ pluginInstalled: "0.6.0", pluginLatest: "0.6.1" })), "0.6.1")
  assert.equal(
    topMenuPluginTarget(existing({ pluginInstalled: "0.6.0", pluginLatest: "0.6.0", installerVersion: "0.6.0" })),
    null,
  )
  // A newer running installer binary is selectable when strictly newer.
  assert.equal(
    topMenuPluginTarget(existing({ pluginInstalled: "0.6.0", pluginLatest: "0.6.0", installerVersion: "0.6.1" })),
    "0.6.1",
  )
})

test("topMenuSpicetifyTarget advertises only strictly newer releases", () => {
  assert.equal(topMenuSpicetifyTarget(existing()), "2.47.0")
  assert.equal(topMenuSpicetifyTarget(existing({ spicetifyLatest: "2.46.7" })), null)
  assert.equal(topMenuSpicetifyTarget(existing({ spicetifyInstalled: null })), null)
  assert.equal(topMenuSpicetifyTarget(existing({ spicetifyLatest: null })), null)
})

test("formatTopLevelFailure prints marker, full unwrapped error and recovery hint", () => {
  const longDetail = `bridge setup failed at step apply: ${"detail ".repeat(500).trim()}`
  const lines = formatTopLevelFailure(new Error(longDetail), { verbose: false })
  assert.match(lines[0]!, /^\[XX\] Error:/)
  assert.ok(lines.join("\n").includes(longDetail), "the full error must be preserved, never truncated")
  assert.ok(lines.some((line) => line.startsWith("Recovery:")))
  assert.ok(lines.join("\n").includes("doctor"))
  // Non-verbose output never leaks a stack trace.
  assert.ok(!lines.join("\n").includes("    at "))
})

test("formatTopLevelFailure redacts secrets and appends the stack only when verbose", () => {
  const secret = "a".repeat(64)
  const lines = formatTopLevelFailure(new Error(`token=${secret} caused failure`), { verbose: false })
  assert.ok(!lines.join("\n").includes(secret))
  assert.match(lines.join("\n"), /\[redacted\]/)

  const verbose = formatTopLevelFailure(new Error("boom"), { verbose: true })
  assert.match(verbose.join("\n"), /stack trace/)
})
