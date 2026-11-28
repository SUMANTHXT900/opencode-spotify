// ISS-1: clean-slate first-run initialization of %APPDATA%\spicetify.
// A fresh official install only lays down %LOCALAPPDATA%\spicetify; the
// bridge must never be attempted before config-xpui.ini, Extensions/ and
// Backup/ exist. Failures halt with the full unwrapped error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult, Runtime } from "../src/cli/types.ts";
import {
  ensureSpicetifyFirstRun,
  fullStepFailure,
  spicetifyFirstRunPaths,
} from "../src/cli/spicetify-official.ts";

interface Calls {
  file: string;
  args: string[];
}

function cleanSlateRuntime(
  root: string,
  options: {
    appdata: string;
    local: string;
    run?: (file: string, args: string[]) => Promise<CommandResult> | CommandResult;
  },
): Runtime & { calls: Calls[] } {
  const calls: Calls[] = [];
  const runtime = {
    calls,
    platform: "win32" as const,
    arch: "x64",
    env: { APPDATA: options.appdata, LOCALAPPDATA: options.local } as NodeJS.ProcessEnv,
    cwd: root,
    homedir: root,
    async run(file: string, args: string[]) {
      calls.push({ file, args });
      if (options.run) return options.run(file, args);
      return { code: 1, stdout: "", stderr: "" };
    },
    async which(_name: string) {
      return undefined;
    },
    exists: (path: string) => {
      try {
        return existsSync(path);
      } catch {
        return false;
      }
    },
    isFile: (path: string) => {
      try {
        return existsSync(path);
      } catch {
        return false;
      }
    },
    readText: (_path: string): string => {
      throw new Error("not needed");
    },
    writeText: () => {},
    copyFile: () => {},
    mkdir: (path: string) => {
      mkdirSync(path, { recursive: true });
    },
    remove: () => {},
    now: () => Date.now(),
    async portOpen() {
      return false;
    },
  };
  return runtime as unknown as Runtime & { calls: Calls[] };
}

test("clean slate: LOCALAPPDATA binary present but APPDATA missing triggers first-run init", async () => {
  const root = await mkdtemp(join(tmpdir(), "spx-first-run-"));
  try {
    const appdata = join(root, "Roaming");
    const local = join(root, "Local");
    await mkdir(join(local, "spicetify"), { recursive: true });
    const exe = join(local, "spicetify", "spicetify.exe");
    await writeFile(exe, "binary");
    const runtime = cleanSlateRuntime(root, {
      appdata,
      local,
      run: async (file, args) => {
        // `spicetify` with no args performs the first-run init: it creates
        // the state dir and config on disk.
        assert.equal(file, exe);
        assert.deepEqual(args, []);
        const paths = spicetifyFirstRunPaths(runtime);
        await mkdir(paths.stateDir, { recursive: true });
        await writeFile(paths.configPath, "[AdditionalOptions]\n");
        return { code: 0, stdout: "initialized", stderr: "" };
      },
    });
    const paths = spicetifyFirstRunPaths(runtime);
    assert.equal(existsSync(paths.configPath), false, "clean slate: no config yet");

    const result = await ensureSpicetifyFirstRun(runtime, exe);
    assert.equal(result.code, 0, result.error);
    assert.equal(result.initialized, true);
    assert.equal(existsSync(paths.configPath), true, "config-xpui.ini created");
    assert.equal(existsSync(paths.extensionsDir), true, "Extensions/ created");
    assert.equal(existsSync(paths.backupDir), true, "Backup/ created");
    assert.deepEqual(runtime.calls, [{ file: exe, args: [] }], "first-run init invoked before any bridge work");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("already-initialized state runs no child process", async () => {
  const root = await mkdtemp(join(tmpdir(), "spx-first-run-ready-"));
  try {
    const appdata = join(root, "Roaming");
    const local = join(root, "Local");
    await mkdir(join(appdata, "spicetify"), { recursive: true });
    const runtime = cleanSlateRuntime(root, {
      appdata,
      local,
      run: () => {
        throw new Error("initialized state must not spawn anything");
      },
    });
    const paths = spicetifyFirstRunPaths(runtime);
    await writeFile(paths.configPath, "[AdditionalOptions]\n");
    const result = await ensureSpicetifyFirstRun(runtime, join(local, "spicetify", "spicetify.exe"));
    assert.equal(result.code, 0);
    assert.equal(result.initialized, true);
    assert.equal(runtime.calls.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("failed init halts with the full unwrapped error (never a generic label)", async () => {
  const root = await mkdtemp(join(tmpdir(), "spx-first-run-fail-"));
  try {
    const appdata = join(root, "Roaming");
    const local = join(root, "Local");
    await mkdir(join(local, "spicetify"), { recursive: true });
    const exe = join(local, "spicetify", "spicetify.exe");
    await writeFile(exe, "binary");
    const runtime = cleanSlateRuntime(root, {
      appdata,
      local,
      run: (file, args) => ({
        code: 1,
        stdout: "spicetify stdout line one\nspicetify stdout line two",
        stderr: "spicetify stderr detail: cannot create config",
      }),
    });
    const result = await ensureSpicetifyFirstRun(runtime, exe);
    assert.equal(result.initialized, false);
    assert.notEqual(result.code, 0);
    const error = result.error ?? "";
    // Full unwrapped detail: message, exit code, complete streams, path, hint.
    assert.match(error, /exit code: 1/);
    assert.match(error, /spicetify stdout line one\nspicetify stdout line two/);
    assert.match(error, /cannot create config/);
    assert.ok(error.includes(exe), "failing file path is printed");
    assert.match(error, /recovery:/);
    assert.ok(!/^Bridge install failed$/.test(error.trim()), "never swallowed behind a generic label");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("missing executable reports the failing path with a recovery hint", async () => {
  const root = await mkdtemp(join(tmpdir(), "spx-first-run-noexe-"));
  try {
    const appdata = join(root, "Roaming");
    const local = join(root, "Local");
    await mkdir(root, { recursive: true });
    const runtime = cleanSlateRuntime(root, { appdata, local });
    const result = await ensureSpicetifyFirstRun(runtime, null);
    assert.equal(result.code, 1);
    assert.match(result.error ?? "", /spicetify\.exe/);
    assert.match(result.error ?? "", /recovery:/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fullStepFailure prints message, exit code, full streams, path and hint", () => {
  const text = fullStepFailure({
    step: "Bridge install failed",
    file: "C:\\pwsh.exe",
    args: ["-File", "install-extension.ps1", "-Install"],
    result: {
      code: 3,
      stdout: "line one\nline two\nline three",
      stderr: "boom detail",
      error: "wrapped message",
    },
    hint: "re-run setup",
  });
  assert.match(text, /Bridge install failed/);
  assert.match(text, /exit code: 3/);
  assert.match(text, /line one\nline two\nline three/);
  assert.match(text, /boom detail/);
  assert.match(text, /C:\\pwsh\.exe/);
  assert.match(text, /re-run setup/);
});
