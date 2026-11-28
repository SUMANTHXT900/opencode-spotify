// ISS-2: complete removal after an aborted first setup (Spotify never
// patched, no Spicetify backup) must skip `spicetify restore` safely and
// complete cleanly — while a patched install missing its backup still blocks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isStockSpotifySnapshot, runUninstall } from "../src/cli/uninstall.ts";
import type { UninstallDeps } from "../src/cli/uninstall.ts";
import type { SpotifyAppSnapshot } from "../src/cli/spicetify.ts";
import { context, fakeDetection, fakePrompt, fakeRuntime, fakeUi } from "./cli-fixture.ts";
import type { FakeRuntime } from "./cli-fixture.ts";

const LOCAL_DIR = "C:\\Users\\Test\\AppData\\Local\\spicetify";
const CONFIG_DIR = "C:\\Users\\Test\\AppData\\Roaming\\spicetify";
const BACKUP_DIR = `${CONFIG_DIR}\\Backup`;
const APPS_DIR = "C:\\Users\\Test\\AppData\\Roaming\\Spotify\\Apps";

function completeEnv(runtime: FakeRuntime): void {
  runtime.env.OPENCODE_SPOTIFY_UNINSTALL = "complete";
}

/** %LOCALAPPDATA%\spicetify exists (fresh binary) but %APPDATA%\spicetify has no backup. */
function abortedSetupRuntime(): FakeRuntime {
  const runtime = fakeRuntime();
  completeEnv(runtime);
  const realExists = runtime.exists.bind(runtime);
  runtime.exists = (path: string) =>
    path === LOCAL_DIR || path === CONFIG_DIR || path === BACKUP_DIR || realExists(path);
  return runtime;
}

function stockSnapshot(): SpotifyAppSnapshot {
  return {
    ok: true,
    appsDir: APPS_DIR,
    files: [
      { path: `${APPS_DIR}\\xpui.spa`, exists: true, size: 5_000_000, mtimeMs: 1 },
      { path: `${APPS_DIR}\\login.spa`, exists: true, size: 1_000_000, mtimeMs: 1 },
    ],
    modDirs: [
      { path: `${APPS_DIR}\\xpui`, exists: false },
      { path: `${APPS_DIR}\\login`, exists: false },
    ],
  };
}

function patchedSnapshot(): SpotifyAppSnapshot {
  const snapshot = stockSnapshot();
  return {
    ...snapshot,
    modDirs: [
      { path: `${APPS_DIR}\\xpui`, exists: true },
      { path: `${APPS_DIR}\\login`, exists: true },
    ],
  };
}

function cleanSlateDeps(snapshot: SpotifyAppSnapshot): {
  removed: string[];
  deps: UninstallDeps;
} {
  const removed: string[] = [];
  const deps = {
    pathInfo: (_path: string) => ({ symlink: false, realPath: null as string | null }),
    removePath: (path: string) => {
      removed.push(path);
    },
    fileSize: (_path: string) => null as number | null,
    captureApps: () => snapshot,
    verifyRestore: async () => ({ ok: true as const }),
  };
  return { removed, deps };
}

function abortedDetection(runtime: FakeRuntime) {
  return fakeDetection(runtime, {
    spicetify: {
      available: true,
      path: "C:\\Users\\Test\\AppData\\Local\\spicetify\\spicetify.exe",
      version: "2.46.7",
      owner: "script",
      configPath: "C:\\Users\\Test\\AppData\\Roaming\\spicetify\\config-xpui.ini",
      extensionsDir: "C:\\Users\\Test\\AppData\\Roaming\\spicetify\\Extensions",
      bridgeRegistered: false,
    },
    bridge: {
      configExists: true,
      credentialValid: true,
      installed: false,
      origins: 0,
      extensionPath: null,
      extensionExists: false,
      registration: "absent" as const,
      protocol: 2,
    },
  });
}

test("complete removal after an aborted first setup skips restore and completes cleanly", async () => {
  const runtime = abortedSetupRuntime();
  const { removed, deps } = cleanSlateDeps(stockSnapshot());
  const ui = fakeUi();
  const ctx = context(runtime, ui, fakePrompt(), {
    command: "uninstall",
    nonInteractive: true,
    yes: true,
  });
  ctx.detection = abortedDetection(runtime);

  assert.equal(await runUninstall(ctx, deps), 0, ui.lines.join("\n"));
  const calls = runtime.calls.map((call) => `${call.file} ${call.args.join(" ")}`);
  assert.ok(!calls.some((command) => command.endsWith(" restore")), "no spicetify restore for stock Spotify");
  assert.ok(!calls.some((command) => command.includes(" backup")), "no new recovery backup");
  assert.ok(calls.some((command) => command.includes("plugin remove")), "owned registration is still removed");
  assert.deepEqual(removed, [], "no Spicetify-owned path is deleted without a validated backup");
  assert.match(ui.lines.join("\n"), /stock/i, "the stock skip is disclosed, not silent");
});

test("a patched Spotify install missing its backup still blocks complete removal", async () => {
  const runtime = abortedSetupRuntime();
  const { deps } = cleanSlateDeps(patchedSnapshot());
  const ui = fakeUi();
  const ctx = context(runtime, ui, fakePrompt(), {
    command: "uninstall",
    nonInteractive: true,
    yes: true,
  });
  ctx.detection = abortedDetection(runtime);

  assert.equal(await runUninstall(ctx, deps), 1, ui.lines.join("\n"));
  assert.equal(runtime.calls.length, 0, "nothing runs once the restore guard blocks");
  assert.match(ui.lines.join("\n"), /blocked/i);
});

test("an active bridge registration still blocks even when mod dirs are absent", async () => {
  const runtime = abortedSetupRuntime();
  const { deps } = cleanSlateDeps(stockSnapshot());
  const ui = fakeUi();
  const ctx = context(runtime, ui, fakePrompt(), {
    command: "uninstall",
    nonInteractive: true,
    yes: true,
  });
  // The bridge was registered (Spicetify applied at some point), so the
  // invalid backup must block even though no mod dirs are observable.
  const base = abortedDetection(runtime);
  ctx.detection = {
    ...base,
    spicetify: { ...base.spicetify, bridgeRegistered: true },
  };

  assert.equal(await runUninstall(ctx, deps), 1, ui.lines.join("\n"));
  assert.equal(runtime.calls.length, 0, "nothing runs once the restore guard blocks");
  assert.match(ui.lines.join("\n"), /blocked/i);
});

test("isStockSpotifySnapshot only trusts an observable absence of extracted mod dirs", () => {
  assert.equal(isStockSpotifySnapshot(stockSnapshot()), true);
  assert.equal(isStockSpotifySnapshot(patchedSnapshot()), false);
  assert.equal(isStockSpotifySnapshot({ ok: false, appsDir: APPS_DIR, files: [], modDirs: [] }), false);
  assert.equal(
    isStockSpotifySnapshot({ ok: true, appsDir: null, files: [], modDirs: [{ path: "x", exists: false }] }),
    false,
  );
});
