// Fake-Runtime tests for src/cli/opencode.ts. Never touches a real opencode
// binary or live config: every Runtime is stubbed in-memory.
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  addGlobalPlugin,
  inspectGlobalPluginConfig,
  inspectOpenCode,
  listPlugins,
  listPluginsDetailed,
  neutralCwd,
  parsePluginList,
  projectPlugins,
  reconcileRegistration,
  registrationReloadNeeded,
  removeGlobalPlugin,
  stalePluginSpecs,
  updateGlobalPlugin,
  verifyRegistrationWithRetries,
} from "../src/cli/opencode.ts"
import { createCancelToken } from "../src/cli/cancel.ts"
import type { CommandResult, ExecOptions, Runtime } from "../src/cli/types.ts"

interface RecordedCall {
  file: string
  args: string[]
  options?: ExecOptions
}

interface FakeConfig {
  which?: Record<string, string | undefined>
  onRun?: (file: string, args: string[]) => CommandResult
  exists?: (path: string) => boolean
  isFile?: (path: string) => boolean
  env?: NodeJS.ProcessEnv
  homedir?: string
  cwd?: string
}

function ok(stdout = "", stderr = ""): CommandResult {
  return { code: 0, stdout, stderr }
}

function fail(stderr: string, stdout = ""): CommandResult {
  return { code: 1, stdout, stderr }
}

function createFakeRuntime(config: FakeConfig = {}): Runtime & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const whichMap = config.which ?? {}
  return {
    calls,
    platform: "win32",
    arch: "x64",
    env: config.env ?? {},
    cwd: config.cwd ?? "C:\\work\\repo",
    homedir: config.homedir ?? "C:\\Users\\fake",
    async run(file: string, args: string[], options?: ExecOptions): Promise<CommandResult> {
      calls.push({ file, args, options })
      if (!config.onRun) throw new Error(`unstubbed run: ${file} ${args.join(" ")}`)
      return config.onRun(file, args)
    },
    async which(name: string): Promise<string | undefined> {
      return whichMap[name]
    },
    exists: config.exists ?? (() => false),
    isFile: config.isFile ?? (() => false),
    readText: () => {
      throw new Error("readText is stubbed out")
    },
    writeText: () => {},
    copyFile: () => {},
    mkdir: () => {},
    remove: () => {},
    now: () => 0,
    async portOpen(): Promise<boolean> {
      return false
    },
  }
}

function stubRun(routes: Record<string, CommandResult>): (file: string, args: string[]) => CommandResult {
  return (file: string, args: string[]) => {
    const key = `${file} ${args.join(" ")}`
    const hit = routes[key]
    if (!hit) throw new Error(`unstubbed call: ${key}`)
    return hit
  }
}

const OPENCODE_BIN = "C:\\tools\\opencode.exe"
const withBin = { opencode: OPENCODE_BIN }

test("missing opencode reports unavailable without running anything", async () => {
  const runtime = createFakeRuntime({ which: {} })
  const info = await inspectOpenCode(runtime)
  assert.equal(info.available, false)
  assert.equal(info.path, null)
  assert.equal(info.version, null)
  assert.equal(info.configPath, null)
  assert.equal(info.configExists, false)
  assert.equal(info.plugin.registered, false)
  assert.equal(info.nativeCommands, false)
  assert.match(info.error ?? "", /not found/i)
  assert.equal(runtime.calls.length, 0)
})

test("parsePluginList handles normal rows and ignores noise", () => {
  const rows = parsePluginList(
    ["ID        VERSION  SOURCE", "------------------------------", "opencode-spotify  0.6.0  npm:opencode-spotify@0.6.0", "other-plugin      1.2.3  github:user/other", ""].join("\n"),
  )
  assert.deepEqual(rows, [
    { id: "opencode-spotify", version: "0.6.0", source: "npm:opencode-spotify@0.6.0" },
    { id: "other-plugin", version: "1.2.3", source: "github:user/other" },
  ])
})

test("parsePluginList keeps local rows and sources containing spaces", () => {
  const rows = parsePluginList("opencode-spotify  local  C:\\Users\\me\\My Plugins\\opencode-spotify\n")
  assert.deepEqual(rows, [
    { id: "opencode-spotify", version: "local", source: "C:\\Users\\me\\My Plugins\\opencode-spotify" },
  ])
})

test("parsePluginList rejoins wrapped continuation rows", () => {
  const rows = parsePluginList(
    ["ID  VERSION  SOURCE", "opencode-spotify  0.6.0", "  C:\\plugins\\opencode-spotify", "other-plugin  1.0.0  npm:other@1.0.0"].join("\n"),
  )
  assert.deepEqual(rows, [
    { id: "opencode-spotify", version: "0.6.0", source: "C:\\plugins\\opencode-spotify" },
    { id: "other-plugin", version: "1.0.0", source: "npm:other@1.0.0" },
  ])
})

test("parsePluginList rejoins a source split mid-path", () => {
  const rows = parsePluginList("opencode-spotify  0.6.0  C:\\Users\\me\\plug\n  ins\\opencode-spotify\n")
  assert.deepEqual(rows, [
    { id: "opencode-spotify", version: "0.6.0", source: "C:\\Users\\me\\plugins\\opencode-spotify" },
  ])
})

test("parsePluginList ignores empty and no-plugin output", () => {
  assert.deepEqual(parsePluginList(""), [])
  assert.deepEqual(parsePluginList("No plugins installed\n"), [])
  assert.deepEqual(parsePluginList("(no plugins installed)\n"), [])
})

test("inspectOpenCode lists global plugins from a neutral cwd", async () => {
  const temp = "C:\\Temp"
  const runtime = createFakeRuntime({
    which: withBin,
    env: { TEMP: temp },
    exists: (path) => path === temp,
    onRun: stubRun({
      "opencode --version": ok("opencode 1.2.3\n"),
      "opencode debug paths config": ok(`${temp}\\config.json\n`),
      "opencode plugin list": ok("ID  VERSION  SOURCE\nopencode-spotify  0.6.0  npm:opencode-spotify@0.6.0\n"),
      "opencode plugin --help": ok("Commands:\n  add <spec>     add a plugin\n  remove <spec>  remove a plugin\n  list           list plugins\n"),
    }),
  })
  const info = await inspectOpenCode(runtime)
  assert.equal(info.available, true)
  assert.equal(info.path, OPENCODE_BIN)
  assert.equal(info.version, "1.2.3")
  assert.equal(info.plugin.registered, true)
  assert.equal(info.plugin.version, "0.6.0")
  assert.equal(info.plugin.source, "npm:opencode-spotify@0.6.0")
  assert.equal(info.plugin.local, false)
  assert.equal(info.plugin.spec, "npm:opencode-spotify@0.6.0")
  assert.equal(info.nativeCommands, true)
  const listCall = runtime.calls.find((call) => call.args.join(" ") === "plugin list")
  assert.ok(listCall?.options?.cwd, "global list runs from a neutral cwd")
  assert.ok(listCall.options.cwd.startsWith(tmpdir()), `neutral cwd is under os.tmpdir(): ${listCall.options.cwd}`)
  assert.notEqual(listCall.options.cwd, temp, "never the shadowing TEMP root")
  assert.deepEqual(readdirSync(listCall.options.cwd), ["opencode.json"], "neutral cwd carries only the seeded context marker")
  assert.equal(typeof listCall.options.timeoutMs, "number")
  // The project cwd must never leak into the global list query.
  assert.ok(!runtime.calls.some((call) => call.options?.cwd === runtime.cwd))
})

test("neutralCwd is a stable temp subdir with a seeded marker, never the TEMP root (ISS-4 live)", () => {
  const temp = "C:\\Temp"
  const first = neutralCwd(createFakeRuntime({ env: { TEMP: temp, TMP: "C:\\Tmp" }, homedir: "C:\\Users\\fake" }))
  const second = neutralCwd(createFakeRuntime({ env: {}, homedir: "C:\\Users\\fake" }))
  // Stable: the same directory every call, so the OpenCode background service
  // warms the cwd context once instead of going cold on a fresh mkdtemp
  // (which reported "No plugins found" despite a registered global plugin).
  assert.equal(first, second, "stable across calls: no fresh-per-call cold dir")
  for (const dir of [first, second]) {
    assert.ok(dir.startsWith(tmpdir()), `neutral cwd lives under os.tmpdir(): ${dir}`)
    assert.notEqual(dir, tmpdir(), "never the temp root itself")
    assert.notEqual(dir, temp, "never the shadowing $env:TEMP directory")
    assert.equal(existsSync(dir), true)
    // Only the seeded opencode.json context marker: no package.json or
    // node_modules shadowing, and no project plugin entries.
    assert.deepEqual(readdirSync(dir), ["opencode.json"], "only the seeded marker lives here")
  }
})

test("config discovery trims trailing newlines and CRLF", async () => {
  for (const ending of ["\n", "\r\n", "\n\n"]) {
    const configPath = "C:\\Users\\fake\\config.json"
    const runtime = createFakeRuntime({
      which: withBin,
      env: {},
      homedir: "C:\\Users\\fake",
      exists: (path) => path === configPath,
      isFile: (path) => path === configPath,
      onRun: stubRun({
        "opencode --version": ok("1.2.3"),
        "opencode debug paths config": ok(`\n${configPath}${ending}`),
        "opencode plugin list": ok("No plugins installed\n"),
        "opencode plugin --help": ok("list plugins\n"),
      }),
    })
    const info = await inspectOpenCode(runtime)
    assert.equal(info.configPath, configPath)
    assert.equal(info.configExists, true)
    assert.equal(info.plugin.registered, false)
  }
})

test("config discovery resolves a directory result to opencode.json", async () => {
  const dir = "C:\\Users\\fake\\.config\\opencode"
  const file = `${dir}\\opencode.json`
  const runtime = createFakeRuntime({
    which: withBin,
    env: {},
    homedir: "C:\\Users\\fake",
    exists: (path) => path === dir || path === file,
    isFile: (path) => path === file,
    onRun: stubRun({
      "opencode --version": ok("2.4.1"),
      "opencode debug paths config": ok(`${dir}\r\n`),
      "opencode plugin list": ok("No plugins found\n"),
      "opencode plugin --help": ok("add remove\n"),
    }),
  })
  const info = await inspectOpenCode(runtime)
  assert.equal(info.configPath, file)
  assert.equal(info.configExists, true)
})

test("config discovery handles CRLF list output", async () => {
  const runtime = createFakeRuntime({
    which: withBin,
    env: {},
    homedir: "C:\\Users\\fake",
    exists: () => false,
    onRun: stubRun({
      "opencode --version": ok("1.2.3"),
      "opencode debug paths config": ok("C:\\Users\\fake\\config.json\r\n"),
      "opencode plugin list": ok("ID  VERSION  SOURCE\r\nopencode-spotify  0.6.0  npm:opencode-spotify@0.6.0\r\n"),
      "opencode plugin --help": ok("add remove\n"),
    }),
  })
  const info = await inspectOpenCode(runtime)
  assert.equal(info.configPath, "C:\\Users\\fake\\config.json")
  assert.equal(info.configExists, false)
  assert.equal(info.plugin.registered, true)
})

test("native command detection requires both add and remove", async () => {
  const helpFor = (help: string) =>
    createFakeRuntime({
      which: withBin,
      env: {},
      exists: () => false,
      onRun: stubRun({
        "opencode --version": ok("1.2.3"),
        "opencode debug paths config": ok(""),
        "opencode plugin list": ok(""),
        "opencode plugin --help": ok(help),
      }),
    })
  assert.equal((await inspectOpenCode(helpFor("add a plugin\nremove a plugin\n"))).nativeCommands, true)
  assert.equal((await inspectOpenCode(helpFor("list installed plugins\n"))).nativeCommands, false)
  assert.equal((await inspectOpenCode(helpFor("add a plugin\n"))).nativeCommands, false)
})

test("local registration captures spec from source", async () => {
  const runtime = createFakeRuntime({
    which: withBin,
    env: {},
    homedir: "C:\\Users\\fake",
    exists: () => false,
    onRun: stubRun({
      "opencode --version": ok("1.2.3"),
      "opencode debug paths config": ok(""),
      "opencode plugin list": ok("opencode-spotify  local  C:\\dev\\opencode-spotify\n"),
      "opencode plugin --help": ok("add remove\n"),
    }),
  })
  const info = await inspectOpenCode(runtime)
  assert.equal(info.plugin.registered, true)
  assert.equal(info.plugin.local, true)
  assert.equal(info.plugin.spec, "C:\\dev\\opencode-spotify")
})

test("spec falls back to id@version when the source is absent", async () => {
  const runtime = createFakeRuntime({
    which: withBin,
    env: {},
    homedir: "C:\\Users\\fake",
    exists: () => false,
    onRun: stubRun({
      "opencode --version": ok("1.2.3"),
      "opencode debug paths config": ok(""),
      "opencode plugin list": ok("opencode-spotify  0.6.0\n"),
      "opencode plugin --help": ok("add remove\n"),
    }),
  })
  const info = await inspectOpenCode(runtime)
  assert.equal(info.plugin.registered, true)
  assert.equal(info.plugin.local, false)
  assert.equal(info.plugin.spec, "opencode-spotify@0.6.0")
})

test("addGlobalPlugin uses exact argv, logs lines, and propagates failure", async () => {
  const spec = "npm:opencode-spotify@0.6.0"
  const logged: string[] = []
  const runtime = createFakeRuntime({
    onRun: (file, args) => {
      assert.equal(file, "opencode")
      assert.deepEqual(args, ["plugin", "add", spec])
      return ok(`added ${spec}\n`, "")
    },
  })
  const result = await addGlobalPlugin(runtime, spec, { log: (line) => logged.push(line) })
  assert.equal(result.code, 0)
  assert.equal(result.stdout, `added ${spec}\n`)
  assert.deepEqual(logged, [`added ${spec}`])
  assert.equal(runtime.calls[0]?.file, "opencode")
  assert.deepEqual(runtime.calls[0]?.args, ["plugin", "add", spec])
  assert.equal(typeof runtime.calls[0]?.options?.timeoutMs, "number")

  const failing = createFakeRuntime({ onRun: () => fail("registry unreachable\n") })
  const failed = await addGlobalPlugin(failing, spec)
  assert.equal(failed.code, 1)
  assert.equal(failed.stderr, "registry unreachable\n")
  assert.match(failed.error ?? "", /registry unreachable/)
})

test("removeGlobalPlugin uses exact argv and propagates failure", async () => {
  const runtime = createFakeRuntime({ onRun: () => ok("removed\n") })
  const result = await removeGlobalPlugin(runtime, "opencode-spotify")
  assert.equal(result.code, 0)
  assert.equal(result.stdout, "removed\n")
  assert.deepEqual(runtime.calls[0]?.args, ["plugin", "remove", "opencode-spotify"])
  assert.equal(typeof runtime.calls[0]?.options?.timeoutMs, "number")

  const failing = createFakeRuntime({ onRun: () => fail("not installed\n") })
  const failed = await removeGlobalPlugin(failing, "opencode-spotify")
  assert.equal(failed.code, 1)
  assert.match(failed.error ?? "", /not installed/)
})

test("updateGlobalPlugin uses exact argv with and without a target", async () => {
  const runtime = createFakeRuntime({ onRun: () => ok("updated\n") })
  await updateGlobalPlugin(runtime, "opencode-spotify")
  await updateGlobalPlugin(runtime)
  await updateGlobalPlugin(runtime, "   ")
  assert.deepEqual(
    runtime.calls.map((call) => call.args),
    [
      ["plugin", "update", "opencode-spotify"],
      ["plugin", "update"],
      ["plugin", "update"],
    ],
  )

  const failing = createFakeRuntime({ onRun: () => ({ code: 2, stdout: "partial\n", stderr: "update failed\n" }) })
  const failed = await updateGlobalPlugin(failing, "opencode-spotify")
  assert.equal(failed.code, 2)
  assert.equal(failed.stdout, "partial\n")
  assert.equal(failed.stderr, "update failed\n")
  assert.match(failed.error ?? "", /update failed/)
})

test("blank specs fail without running opencode", async () => {
  const runtime = createFakeRuntime({ onRun: () => ok("") })
  assert.equal((await addGlobalPlugin(runtime, "   ")).code, 1)
  assert.equal((await removeGlobalPlugin(runtime, "")).code, 1)
  assert.equal(runtime.calls.length, 0)
})

test("listPlugins runs from the given cwd and returns [] on failure", async () => {
  const runtime = createFakeRuntime({
    onRun: (file, args) => {
      assert.equal(file, "opencode")
      assert.deepEqual(args, ["plugin", "list"])
      return ok("opencode-spotify  0.6.0  npm:opencode-spotify@0.6.0\n")
    },
  })
  assert.deepEqual(await listPlugins(runtime, "C:\\Temp"), [
    { id: "opencode-spotify", version: "0.6.0", source: "npm:opencode-spotify@0.6.0" },
  ])
  assert.equal(runtime.calls[0]?.options?.cwd, "C:\\Temp")
  assert.equal(typeof runtime.calls[0]?.options?.timeoutMs, "number")
  const failing = createFakeRuntime({ onRun: () => fail("boom\n") })
  assert.deepEqual(await listPlugins(failing, "C:\\Temp"), [])
})

test("projectPlugins lists from runtime.cwd and global inspect stays neutral", async () => {
  const projectDir = "C:\\work\\repo"
  const neutral = "C:\\Temp"
  const routes = {
    "opencode --version": ok("1.2.3"),
    "opencode debug paths config": ok(""),
    "opencode plugin list": ok("opencode-spotify  local  C:\\dev\\opencode-spotify\n"),
    "opencode plugin --help": ok("add remove\n"),
  }
  const runtime = createFakeRuntime({
    which: withBin,
    env: { TEMP: neutral },
    cwd: projectDir,
    homedir: "C:\\Users\\fake",
    exists: (path) => path === neutral,
    onRun: stubRun(routes),
  })
  // Project-aware: sees the local-path checkout that shadows the install.
  assert.deepEqual(await projectPlugins(runtime), [
    { id: "opencode-spotify", version: "local", source: "C:\\dev\\opencode-spotify" },
  ])
  const projectCall = runtime.calls.find((call) => call.args.join(" ") === "plugin list")
  assert.equal(projectCall?.options?.cwd, projectDir)
  assert.equal(typeof projectCall?.options?.timeoutMs, "number")

  // Global inspect from the same runtime still queries the neutral cwd, so a
  // project-local checkout is not mistaken for the global registration.
  const neutralRuntime = createFakeRuntime({
    which: withBin,
    env: { TEMP: neutral },
    cwd: projectDir,
    homedir: "C:\\Users\\fake",
    exists: (path) => path === neutral,
    onRun: stubRun({
      ...routes,
      "opencode plugin list": ok("No plugins installed\n"),
    }),
  })
  const info = await inspectOpenCode(neutralRuntime)
  assert.equal(info.plugin.registered, false)
  assert.equal(info.plugin.state, "absent")
  const listCall = neutralRuntime.calls.find((call) => call.args.join(" ") === "plugin list")
  assert.ok(listCall?.options?.cwd, "global list runs from a neutral cwd")
  assert.ok(listCall.options.cwd.startsWith(tmpdir()), `neutral cwd is under os.tmpdir(): ${listCall.options.cwd}`)
  assert.notEqual(listCall.options.cwd, neutral, "never the shadowing TEMP root")
})

test("projectPlugins returns [] when opencode or the list fails", async () => {
  assert.deepEqual(await projectPlugins(createFakeRuntime({ which: {} })), [])
  const failing = createFakeRuntime({
    which: withBin,
    cwd: "C:\\work\\repo",
    onRun: () => fail("boom\n"),
  })
  assert.deepEqual(await projectPlugins(failing), [])
})

// ---- cancellation (F6): tree kill, cancelled result, never retried ----

const mutations = [
  { name: "add", run: (runtime: Runtime, opts: { cancel?: ReturnType<typeof createCancelToken>; bin?: string }) => addGlobalPlugin(runtime, "opencode-spotify@0.6.0", opts), argv: ["plugin", "add", "opencode-spotify@0.6.0"] },
  { name: "remove", run: (runtime: Runtime, opts: { cancel?: ReturnType<typeof createCancelToken>; bin?: string }) => removeGlobalPlugin(runtime, "opencode-spotify", opts), argv: ["plugin", "remove", "opencode-spotify"] },
  { name: "update", run: (runtime: Runtime, opts: { cancel?: ReturnType<typeof createCancelToken>; bin?: string }) => updateGlobalPlugin(runtime, "opencode-spotify", opts), argv: ["plugin", "update", "opencode-spotify"] },
] as const

for (const mutation of mutations) {
  test(`cancel during plugin ${mutation.name} kills the tree once and returns cancelled`, async () => {
    const token = createCancelToken()
    const runtime = createFakeRuntime({
      onRun: () => {
        // The child is killed by the runtime at the cancel boundary; the
        // non-zero close code must never be retried.
        token.request("ctrl-c")
        return { code: 1, stdout: "partial\n", stderr: "" }
      },
    })
    const result = await mutation.run(runtime, { cancel: token, bin: "opencode" })
    assert.equal(runtime.calls.length, 1, "a cancelled mutation is never retried")
    assert.deepEqual(runtime.calls[0]?.args, mutation.argv)
    assert.equal(runtime.calls[0]?.options?.killPolicy, "tree")
    assert.equal(runtime.calls[0]?.options?.cancel, token)
    assert.equal(result.cancelled, true)
    assert.equal(result.code, 1, "the child code is preserved")
    assert.equal(result.error, "Cancelled")
    assert.equal(result.stdout, "partial\n")
  })

  test(`pre-cancelled plugin ${mutation.name} spawns nothing`, async () => {
    const token = createCancelToken()
    token.request("user")
    const runtime = createFakeRuntime({ onRun: () => ok("should not run\n") })
    const result = await mutation.run(runtime, { cancel: token })
    assert.equal(runtime.calls.length, 0)
    assert.equal(result.cancelled, true)
    assert.equal(result.code, 1)
    assert.equal(result.error, "Cancelled")
  })
}

test("cancelled:true from the runtime is honored without a token", async () => {
  const runtime = createFakeRuntime({ onRun: () => ({ code: 130, stdout: "", stderr: "", cancelled: true }) })
  const result = await addGlobalPlugin(runtime, "opencode-spotify@0.6.0")
  assert.equal(result.cancelled, true)
  assert.equal(result.code, 130)
  assert.equal(result.error, "Cancelled")
  assert.equal(runtime.calls.length, 1)
})

test("removeGlobalPlugin uses the resolved binary when none is given (D15)", async () => {
  const homedir = "C:\\Users\\fake"
  const resolved = join(homedir, ".opencode", "bin", "opencode.exe")
  const runtime = createFakeRuntime({
    which: {},
    env: {},
    homedir,
    exists: (path) => path === resolved,
    isFile: (path) => path === resolved,
    onRun: () => ok("removed\n"),
  })
  const result = await removeGlobalPlugin(runtime, "opencode-spotify")
  assert.equal(result.code, 0)
  assert.equal(runtime.calls.length, 1)
  assert.equal(runtime.calls[0]?.file, resolved)
  assert.deepEqual(runtime.calls[0]?.args, ["plugin", "remove", "opencode-spotify"])
  assert.equal(runtime.calls[0]?.options?.killPolicy, "tree")
})

test("an explicit bin overrides resolved discovery for every mutation", async () => {
  const runtime = createFakeRuntime({ which: { opencode: "C:\\tools\\opencode.exe" }, onRun: () => ok("") })
  await addGlobalPlugin(runtime, "opencode-spotify@0.6.0", { bin: "C:\\custom\\opencode.exe" })
  await removeGlobalPlugin(runtime, "opencode-spotify", { bin: "C:\\custom\\opencode.exe" })
  await updateGlobalPlugin(runtime, undefined, { bin: "C:\\custom\\opencode.exe" })
  assert.deepEqual(runtime.calls.map((call) => call.file), [
    "C:\\custom\\opencode.exe",
    "C:\\custom\\opencode.exe",
    "C:\\custom\\opencode.exe",
  ])
})

test("listPluginsDetailed honors cancellation boundaries", async () => {
  const pre = createCancelToken()
  pre.request("sigterm")
  const idle = createFakeRuntime({ onRun: () => ok("") })
  const skipped = await listPluginsDetailed(idle, "C:\\Temp", "opencode", { cancel: pre })
  assert.equal(idle.calls.length, 0)
  assert.equal(skipped.outcome, "failed")
  assert.equal(skipped.detail, "Cancelled")

  const mid = createCancelToken()
  const runtime = createFakeRuntime({
    onRun: () => {
      mid.request("ctrl-c")
      return { code: 0, stdout: "opencode-spotify  0.6.0\n", stderr: "" }
    },
  })
  const listed = await listPluginsDetailed(runtime, "C:\\Temp", "opencode", { cancel: mid })
  assert.equal(runtime.calls.length, 1)
  assert.equal(runtime.calls[0]?.options?.cancel, mid)
  assert.equal(runtime.calls[0]?.options?.killPolicy, "tree")
  assert.equal(listed.outcome, "failed")
  assert.equal(listed.detail, "Cancelled")
  assert.deepEqual(listed.entries, [])
})

test("reconcileRegistration stops at a cancellation boundary", async () => {
  const token = createCancelToken()
  token.request("user")
  const runtime = createFakeRuntime({ onRun: () => ok("") })
  const reconciled = await reconcileRegistration(runtime, "opencode-spotify", "opencode", { cancel: token })
  assert.equal(runtime.calls.length, 0)
  assert.equal(reconciled.state, "unknown")
  assert.equal(reconciled.outcome, "failed")
  assert.equal(reconciled.detail, "Cancelled")
})

test("inspectOpenCode exposes duplicates when the same plugin is configured twice", async () => {
  const temp = "C:\\Temp"
  const runtime = createFakeRuntime({
    which: withBin,
    env: { TEMP: temp },
    exists: (path) => path === temp,
    onRun: stubRun({
      "opencode --version": ok("opencode 2.4.2\n"),
      "opencode debug paths config": ok(`${temp}\\config.json\n`),
      "opencode plugin list": ok(
        "ID                VERSION       SOURCE\nopencode-spotify  0.6.0-beta.3  opencode-spotify@0.6.0-beta.3\nopencode-spotify  0.6.0-beta.4  opencode-spotify@0.6.0-beta.4\n",
      ),
      "opencode plugin --help": ok("Commands:\n  add <spec>     add a plugin\n  remove <spec>  remove a plugin\n  list           list plugins\n"),
    }),
  })
  const info = await inspectOpenCode(runtime)
  assert.equal(info.plugin.registered, true)
  assert.equal(info.plugin.version, "0.6.0-beta.3")
  assert.equal(info.plugin.duplicates.length, 1)
  assert.equal(info.plugin.duplicates[0]?.version, "0.6.0-beta.4")
  assert.deepEqual(stalePluginSpecs(
    [{ id: "opencode-spotify", version: "0.6.0-beta.3", source: "opencode-spotify@0.6.0-beta.3" },
      { id: "opencode-spotify", version: "0.6.0-beta.4", source: "opencode-spotify@0.6.0-beta.4" }],
    "opencode-spotify@0.6.0-beta.4",
  ), ["opencode-spotify@0.6.0-beta.3"])
})

test("inspectOpenCode surfaces a resolved version that lags the configured spec", async () => {
  const temp = "C:\\Temp"
  const runtime = createFakeRuntime({
    which: withBin,
    env: { TEMP: temp },
    exists: (path) => path === temp,
    onRun: stubRun({
      "opencode --version": ok("opencode 2.4.2\n"),
      "opencode debug paths config": ok(`${temp}\\config.json\n`),
      "opencode plugin list": ok(
        "ID                VERSION       SOURCE\nopencode-spotify  0.6.0-beta.3  opencode-spotify@0.6.0-beta.4\n",
      ),
      "opencode plugin --help": ok("Commands:\n  add <spec>     add a plugin\n  remove <spec>  remove a plugin\n  list           list plugins\n"),
    }),
  })
  const info = await inspectOpenCode(runtime)
  assert.equal(info.plugin.registered, true)
  assert.equal(info.plugin.version, "0.6.0-beta.3")
  assert.equal(info.plugin.spec, "opencode-spotify@0.6.0-beta.4")
  assert.equal(registrationReloadNeeded(info.plugin, "0.6.0-beta.4"), true)
})

test("stalePluginSpecs ignores local, path and bare rows", () => {
  assert.deepEqual(stalePluginSpecs(
    [{ id: "opencode-spotify", version: "local", source: "C:\\dev\\opencode-spotify" }],
    "opencode-spotify@0.6.0-beta.4",
  ), [])
  assert.deepEqual(stalePluginSpecs(
    [{ id: "opencode-spotify", version: "0.6.0-beta.3", source: "" }],
    "opencode-spotify@0.6.0-beta.4",
  ), ["opencode-spotify@0.6.0-beta.3"])
  assert.deepEqual(stalePluginSpecs(
    [{ id: "other-plugin", version: "1.0.0", source: "other-plugin@1.0.0" }],
    "opencode-spotify@0.6.0-beta.4",
  ), [])
  assert.deepEqual(stalePluginSpecs([], "opencode-spotify@0.6.0-beta.4"), [])
  assert.deepEqual(stalePluginSpecs(
    [{ id: "opencode-spotify", version: "0.6.0-beta.4", source: "opencode-spotify@0.6.0-beta.4" }],
    "opencode-spotify@0.6.0-beta.4",
  ), [])
})

test("registrationReloadNeeded only fires on a spec match with a lagging version", () => {
  const base = { registered: true, local: false, version: "0.6.0-beta.4", spec: "opencode-spotify@0.6.0-beta.4" }
  assert.equal(registrationReloadNeeded(base, "0.6.0-beta.4"), false)
  assert.equal(registrationReloadNeeded({ ...base, version: "0.6.0-beta.3" }, "0.6.0-beta.4"), true)
  assert.equal(registrationReloadNeeded({ ...base, local: true }, "0.6.0-beta.4"), false)
  assert.equal(registrationReloadNeeded({ ...base, registered: false }, "0.6.0-beta.4"), false)
  assert.equal(registrationReloadNeeded({ ...base, spec: "opencode-spotify@0.6.0-beta.3" }, "0.6.0-beta.4"), false)
  assert.equal(registrationReloadNeeded({ ...base, spec: null }, "0.6.0-beta.4"), false)
  assert.equal(registrationReloadNeeded(base, ""), false)
})

// ---- ISS-4: bounded post-mutation verification retries + config fallback ----

test("verifyRegistrationWithRetries reports a listed registration without retrying", async () => {
  const runtime = createFakeRuntime({
    which: withBin,
    env: {},
    homedir: "C:\\Users\\fake",
    exists: () => false,
    onRun: stubRun({
      "opencode --version": ok("2.4.1"),
      "opencode debug paths config": ok(""),
      "opencode plugin list": ok("opencode-spotify  0.6.0  npm:opencode-spotify@0.6.0\n"),
      "opencode plugin --help": ok("add remove\n"),
    }),
  })
  const verified = await verifyRegistrationWithRetries(runtime, { delayMs: 0 })
  assert.equal(verified.state, "registered")
  assert.equal(verified.match?.version, "0.6.0")
  assert.equal(verified.viaConfig, undefined)
  assert.equal(runtime.calls.filter((call) => call.args.join(" ") === "plugin list").length, 1)
})

test("verifyRegistrationWithRetries retries a transient list failure before concluding", async () => {
  let lists = 0
  const runtime = createFakeRuntime({
    which: withBin,
    env: {},
    homedir: "C:\\Users\\fake",
    exists: () => false,
    onRun: () => {
      lists += 1
      if (lists === 1) return fail("connection reset\n")
      return ok("opencode-spotify  0.6.0  npm:opencode-spotify@0.6.0\n")
    },
  })
  const verified = await verifyRegistrationWithRetries(runtime, { delayMs: 0 })
  assert.equal(verified.state, "registered")
  assert.equal(lists, 2, "one retry after the transient failure")
})

test("verifyRegistrationWithRetries falls back to the global config when the list keeps failing", async () => {
  const appdata = "C:\\Users\\fake\\AppData\\Roaming"
  const configDir = `${appdata}\\opencode`
  const configPath = `${configDir}\\opencode.json`
  const runtime = createFakeRuntime({
    which: withBin,
    env: { APPDATA: appdata },
    homedir: "C:\\Users\\fake",
    exists: (path) => path === configDir || path === configPath,
    isFile: (path) => path === configPath,
    onRun: () => fail("list exploded\n"),
  })
  runtime.readText = (path: string) => {
    assert.equal(path, configPath)
    return JSON.stringify({ plugin: ["opencode-spotify@0.6.0"] })
  }
  const verified = await verifyRegistrationWithRetries(runtime, { delayMs: 0 })
  assert.equal(verified.state, "registered")
  assert.equal(verified.viaConfig, true)
  assert.equal(verified.configSpec, "opencode-spotify@0.6.0")
  assert.equal(runtime.calls.filter((call) => call.args.join(" ") === "plugin list").length, 3, "bounded: up to 3 attempts")
})

test("verifyRegistrationWithRetries reports absent when the list and the config agree", async () => {
  const runtime = createFakeRuntime({
    which: withBin,
    env: {},
    homedir: "C:\\Users\\fake",
    exists: () => false,
    onRun: stubRun({
      "opencode --version": ok("2.4.1"),
      "opencode debug paths config": ok(""),
      "opencode plugin list": ok("No plugins installed\n"),
      "opencode plugin --help": ok("add remove\n"),
    }),
  })
  const verified = await verifyRegistrationWithRetries(runtime, { delayMs: 0 })
  assert.equal(verified.state, "absent")
  assert.equal(verified.viaConfig, undefined)
})

test("inspectGlobalPluginConfig reads json, jsonc, and missing configs", () => {
  const appdata = "C:\\Users\\fake\\AppData\\Roaming"
  const configDir = `${appdata}\\opencode`
  const jsonPath = `${configDir}\\opencode.json`
  const jsoncPath = `${configDir}\\opencode.jsonc`
  const configRuntime = (raw: string | null, useJsonc: boolean) => {
    const path = useJsonc ? jsoncPath : jsonPath
    const runtime = createFakeRuntime({
      env: { APPDATA: appdata },
      homedir: "C:\\Users\\fake",
      exists: (candidate) => raw !== null && (candidate === configDir || candidate === path),
      isFile: (candidate) => raw !== null && candidate === path,
    })
    runtime.readText = () => raw as string
    return { runtime, path }
  }
  const { runtime: json } = configRuntime(JSON.stringify({ plugin: ["opencode-spotify@0.6.0"] }), false)
  assert.deepEqual(inspectGlobalPluginConfig(json), { path: jsonPath, configured: true, spec: "opencode-spotify@0.6.0" })

  const { runtime: jsonc } = configRuntime(`{\n// global plugins\n"plugin": [\n"opencode-spotify@0.6.1-beta.1",\n],\n}`, true)
  assert.deepEqual(inspectGlobalPluginConfig(jsonc), { path: jsoncPath, configured: true, spec: "opencode-spotify@0.6.1-beta.1" })

  const { runtime: other } = configRuntime(JSON.stringify({ plugin: ["other-plugin@1.0.0"] }), false)
  assert.deepEqual(inspectGlobalPluginConfig(other), { path: jsonPath, configured: false, spec: null })

  const { runtime: missing } = configRuntime(null, false)
  assert.deepEqual(inspectGlobalPluginConfig(missing), { path: null, configured: false, spec: null })
})

// Live OpenCode 2.4.2 regression: the global config persists registrations
// under the plural `plugins` key (string entries), which the old singular-
// only parser missed while `plugin list` reported "No plugins found".
test("inspectGlobalPluginConfig handles the OpenCode 2.4.2 plugins shape", () => {
  const appdata = "C:\\Users\\fake\\AppData\\Roaming"
  const configDir = `${appdata}\\opencode`
  const jsonPath = `${configDir}\\opencode.json`
  const configRuntime = (raw: string) => {
    const runtime = createFakeRuntime({
      env: { APPDATA: appdata },
      homedir: "C:\\Users\\fake",
      exists: (candidate) => candidate === configDir || candidate === jsonPath,
      isFile: (candidate) => candidate === jsonPath,
    })
    runtime.readText = () => raw
    return runtime
  }
  // Exact live shape: plural key, plain string spec.
  assert.deepEqual(
    inspectGlobalPluginConfig(configRuntime(JSON.stringify({ plugins: ["opencode-spotify@0.6.0"] }))),
    { path: jsonPath, configured: true, spec: "opencode-spotify@0.6.0" },
  )
  // Object entries carrying the spec under `package`.
  assert.deepEqual(
    inspectGlobalPluginConfig(configRuntime(JSON.stringify({ plugins: [{ package: "opencode-spotify@0.6.0" }] }))),
    { path: jsonPath, configured: true, spec: "opencode-spotify@0.6.0" },
  )
  // Singular legacy key keeps working, and both keys may coexist.
  assert.deepEqual(
    inspectGlobalPluginConfig(configRuntime(JSON.stringify({ plugin: ["other@1.0.0"], plugins: ["opencode-spotify@0.6.0"] }))),
    { path: jsonPath, configured: true, spec: "opencode-spotify@0.6.0" },
  )
  // Neither key names the plugin: not configured.
  assert.deepEqual(
    inspectGlobalPluginConfig(configRuntime(JSON.stringify({ plugins: ["other@1.0.0"] }))),
    { path: jsonPath, configured: false, spec: null },
  )
})

test("inspectOpenCode recovers via config when the list is cold but the config is registered", async () => {
  const appdata = "C:\\Users\\fake\\AppData\\Roaming"
  const configDir = `${appdata}\\opencode`
  const configPath = `${configDir}\\opencode.json`
  const configRuntime = (listStdout: string | null) => {
    const runtime = createFakeRuntime({
      which: withBin,
      env: { APPDATA: appdata },
      homedir: "C:\\Users\\fake",
      exists: (candidate) => candidate === configDir || candidate === configPath,
      isFile: (candidate) => candidate === configPath,
      onRun: stubRun({
        "opencode --version": ok("opencode 2.4.2\n"),
        "opencode debug paths config": ok(""),
        ...(listStdout === null
          ? {}
          : { "opencode plugin list": ok(listStdout) }),
        "opencode plugin --help": ok("add remove\n"),
      }),
    })
    runtime.readText = (path: string) => {
      assert.equal(path, configPath)
      return JSON.stringify({ plugins: ["opencode-spotify@0.6.0"] })
    }
    return runtime
  }
  // Cold list ("No plugins found" despite the registered global config).
  const cold = await inspectOpenCode(configRuntime("No plugins found\n"))
  assert.equal(cold.plugin.registered, true)
  assert.equal(cold.plugin.state, "registered")
  assert.equal(cold.plugin.version, "0.6.0")
  assert.equal(cold.plugin.spec, "opencode-spotify@0.6.0")
  assert.equal(cold.plugin.owner, "official")
  assert.match(cold.plugin.detail ?? "", /verified via .*opencode\.json/)
})

test("inspectOpenCode stays unknown when the list fails and no config entry exists", async () => {
  const runtime = createFakeRuntime({
    which: withBin,
    env: {},
    homedir: "C:\\Users\\fake",
    exists: () => false,
    onRun: stubRun({
      "opencode --version": ok("opencode 2.4.2\n"),
      "opencode debug paths config": ok(""),
      "opencode plugin --help": ok("add remove\n"),
    }),
  })
  const info = await inspectOpenCode({
    ...runtime,
    run: async () => ({ code: 1, stdout: "", stderr: "boom", cancelled: false as const }),
  } as never)
  assert.equal(info.plugin.registered, false)
  assert.equal(info.plugin.state, "unknown")
})
