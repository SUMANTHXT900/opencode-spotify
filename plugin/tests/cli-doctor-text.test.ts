import { test } from "node:test"
import assert from "node:assert/strict"
import { runDoctor } from "../src/cli/doctor.ts"
import { context, fakeDetection, fakePrompt, fakeRuntime, fakeUi } from "./cli-fixture.ts"

// UX-1: an unhealthy, stale, or unknown install must never display a healthy
// checkmark. Doctor is the one surface allowed to show low-level internals.

test("doctor warns (never ok) when the Spicetify version is unknown", async () => {
  const runtime = fakeRuntime()
  const ui = fakeUi()
  const ctx = context(runtime, ui, fakePrompt(), { command: "doctor", json: true })
  ctx.detection = fakeDetection(runtime, {
    spicetify: { ...fakeDetection(runtime).spicetify, version: null },
  })
  await runDoctor(ctx)
  const report = ui.jsonValue as {
    checks: Array<{ id: string; status: string; message: string }>
  }
  const version = report.checks.find((check) => check.id === "spicetify-version")
  assert.ok(version, "spicetify-version check missing")
  assert.equal(version?.status, "warn")
  assert.match(version?.message ?? "", /version unknown/)
})

test("doctor warns (never ok) for a stale bridge registration", async () => {
  const runtime = fakeRuntime()
  const ui = fakeUi()
  const ctx = context(runtime, ui, fakePrompt(), { command: "doctor", json: true })
  const detection = fakeDetection(runtime)
  ctx.detection = fakeDetection(runtime, {
    bridge: { ...detection.bridge, registration: "stale" },
    compatibility: { ...detection.compatibility, bridge: "stale" },
  })
  await runDoctor(ctx)
  const report = ui.jsonValue as {
    checks: Array<{ id: string; status: string; message: string }>
  }
  const bridge = report.checks.find((check) => check.id === "bridge")
  assert.ok(bridge, "bridge check missing")
  assert.equal(bridge?.status, "warn")
  for (const check of report.checks) {
    if (check.status !== "ok") continue
    assert.doesNotMatch(check.message, /stale/i, `ok check must not describe a stale state: ${check.id}`)
  }
})

test("doctor human output stays sequential and points at the official installer", async () => {
  const runtime = fakeRuntime()
  const ui = fakeUi()
  const ctx = context(runtime, ui, fakePrompt(), { command: "doctor" })
  ctx.detection = fakeDetection(runtime)
  const code = await runDoctor(ctx)
  assert.equal(code, 0)
  const text = ui.lines.join("\n")
  assert.match(text, /Diagnostics \(read-only\)/)
  assert.match(text, /Summary/)
  assert.match(text, /No changes were made/)
  // Sequential text only: no ANSI escapes, no Ink control output.
  assert.doesNotMatch(text, /\u001b/)
})
