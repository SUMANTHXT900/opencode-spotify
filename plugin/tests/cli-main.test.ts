import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { main, runTopMenu } from "../src/cli/main.ts"
import { context, fakeDetection, fakeInstallerLock, fakeLogger, fakePrompt, fakeRuntime, fakeUi } from "./cli-fixture.ts"

function manifestVersion(): string {
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { version?: unknown }
  assert.equal(typeof manifest.version, "string")
  return manifest.version as string
}

test("main prints version and help before environment detection", async () => {
  const runtime = fakeRuntime()
  const log = fakeLogger()
  const ui = fakeUi()
  assert.equal(await main(["--version"], { runtime, log, ui, prompt: fakePrompt() }), 0)
  assert.deepEqual(log.lines, [manifestVersion()])
  assert.equal(runtime.calls.length, 0)

  const helpLog = fakeLogger()
  assert.equal(await main(["--help"], { runtime, log: helpLog, ui, prompt: fakePrompt() }), 0)
  assert.match(helpLog.lines.join("\n"), /opencode-spotify/)
  assert.match(helpLog.lines.join("\n"), /--dry-run/)
  assert.equal(runtime.calls.length, 0)
})

test("main rejects unknown commands and options with exit code 2", async () => {
  const runtime = fakeRuntime()
  const log = fakeLogger()
  assert.equal(await main(["frobnicate"], { runtime, log, ui: fakeUi(), prompt: fakePrompt() }), 2)
  assert.match(log.lines.join("\n"), /Unknown command/)
  const optionLog = fakeLogger()
  assert.equal(await main(["status", "--bogus"], { runtime, log: optionLog, ui: fakeUi(), prompt: fakePrompt() }), 2)
  assert.match(optionLog.lines.join("\n"), /Unknown option/)
})

test("main dry-run setup performs no mutations and no network", async () => {
  const runtime = fakeRuntime()
  const log = fakeLogger()
  const ui = fakeUi()
  const ctx = context(runtime, ui, fakePrompt(), { dryRun: true, offline: true, spicetify: "skip" })
  assert.ok(ctx.detection.opencode.available)
  assert.equal(await main(["setup", "--dry-run", "--offline", "--spicetify=skip"], {
    runtime, log, ui, prompt: fakePrompt(),
  }), 0)
  const commands = runtime.calls.map((call) => `${call.file} ${call.args.join(" ")}`)
  assert.ok(!commands.some((command) => command.includes("plugin add")))
  assert.ok(!commands.some((command) => command.includes("install-extension.ps1")))
  assert.ok(!commands.some((command) => command.includes("npm view")))
})

// ---------------------------------------------------------------------------
// UX-1: classic sequential menu, no Ink/React.
// ---------------------------------------------------------------------------

test("bare invocation without a TTY runs setup directly and never hangs on a menu", async () => {
  const runtime = fakeRuntime()
  const log = fakeLogger()
  const ui = fakeUi()
  const lock = fakeInstallerLock()
  const prompt = fakePrompt()
  // The test runner has no TTY stdin, so a bare invocation must fall back to
  // the direct setup flow instead of prompting.
  assert.equal(await main(["--offline"], { runtime, log, ui, prompt, lock }), 0)
  assert.ok(!prompt.asked.includes("Select an option:"), "the classic top-level menu must not appear without a TTY")
})

test("runTopMenu fresh install offers Install / Check status / Exit", async () => {
  const runtime = fakeRuntime()
  runtime.state.opencode.listVersion = null
  const ui = fakeUi()
  const ctx = context(runtime, ui, fakePrompt({ choices: ["status"] }), { command: "setup", offline: true })
  ctx.detection = fakeDetection(runtime)
  assert.equal(await runTopMenu(ctx), 0)
  const text = ui.lines.join("\n")
  assert.match(text, /OpenCode Spotify/)
  assert.match(text, /Environment:/)
  assert.match(text, /not installed yet/)
})

test("runTopMenu existing install prints version status and exits cleanly", async () => {
  const runtime = fakeRuntime()
  const ui = fakeUi()
  const ctx = context(runtime, ui, fakePrompt({ choices: ["exit"] }), { command: "setup", offline: true })
  assert.equal(await runTopMenu(ctx), 0)
  const text = ui.lines.join("\n")
  assert.match(text, /OpenCode Spotify/)
  assert.match(text, /Environment:/)
})

test("runTopMenu closed prompt exits 0 without changes", async () => {
  const runtime = fakeRuntime()
  const ui = fakeUi()
  const ctx = context(runtime, ui, fakePrompt(), { command: "setup", offline: true })
  assert.equal(await runTopMenu(ctx), 0)
  assert.equal(runtime.calls.length, 0)
})

test("top-level failure halts with marker, full unwrapped error and recovery hint", async () => {
  const runtime = fakeRuntime()
  const log = fakeLogger()
  const longDetail = `bridge setup failed: ${"x".repeat(2000)}`
  const lock = fakeInstallerLock()
  const failing = { ...lock, assertHeld: async () => { throw new Error(longDetail) } }
  const code = await main(["setup", "--offline", "--spicetify=skip"], {
    runtime, log, ui: fakeUi(), prompt: fakePrompt(), lock: failing,
  })
  assert.equal(code, 1)
  const text = log.lines.join("\n")
  assert.match(text, /\[XX\] Error:/)
  // The full error is printed unwrapped: never truncated to 400 chars.
  assert.ok(text.includes(longDetail), "the complete error message must be preserved")
  assert.match(text, /Recovery:/)
  assert.match(text, /doctor/)
})

test("src/cli keeps zero ink/react imports (static or dynamic)", () => {
  const cliRoot = fileURLToPath(new URL("../src/cli/", import.meta.url))
  const files: string[] = []
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith(".ts")) files.push(full)
    }
  }
  walk(cliRoot)
  assert.ok(files.length > 0)
  for (const file of files) {
    const source = readFileSync(file, "utf8")
    const label = file.slice(cliRoot.length)
    assert.doesNotMatch(source, /(?:from|import)\s*\(?\s*["'](?:ink|react|react-dom|@inkjs\/ui)["']/i,
      `${label} must not import ink/react`)
    assert.doesNotMatch(source, /require\(\s*["'](?:ink|react|react-dom|@inkjs\/ui)["']\s*\)/,
      `${label} must not require ink/react`)
    assert.doesNotMatch(source, /from\s+["']\.\/ui\/ink\.ts["']/,
      `${label} must not reference the deleted Ink adapter`)
    assert.doesNotMatch(source, /from\s+["']\.\/(glyphs|layout|normalize|tokens|components|ink-view|ink-prompt)\.ts["']/,
      `${label} must not reference a deleted Ink helper`)
  }
})
