#!/usr/bin/env node
/**
 * Change classifier + release-dedup gate for ci.yml (OPT-1 Parts A and C).
 *
 * Pure Node, zero dependencies. The ubuntu-latest `changes` job in
 * .github/workflows/ci.yml runs this file with no arguments; every dynamic
 * value arrives via environment variables (EVENT_NAME mapped from
 * github.event_name, plus the standard GITHUB_EVENT_PATH / GITHUB_OUTPUT
 * files). This script never sees a raw ${{ }} interpolation.
 *
 * Exit 0 on success — including when routing decides to skip Windows jobs
 * (a skip is green, ~5s). Only hard infrastructure failures exit nonzero.
 *
 * Tiers:
 *   0 - docs/repo-meta only (also skipped earlier by paths-ignore; 0s).
 *   1 - workflows/scripts only (.github/workflows/release.yml,
 *       .github/workflows/compatibility.yml, .github/scripts/**) -> ubuntu
 *       policy checks inside the changes job, 0 Windows runners.
 *   2 - modified CLI code/tests only (plugin/src/cli/**, cli-*.test.ts,
 *       beta*.test.ts, every file with status M) -> 1x windows-2025
 *       checks-unit only.
 *   3 - everything else (player/TUI/bridge, package*.json, scripts/**,
 *       added/deleted/renamed CLI files, ci.yml itself, workflow_call tags,
 *       workflow_dispatch, empty/ambiguous diffs) -> full 2x Windows,
 *       fail-closed.
 *
 * Release dedup (Part A): on a plain `push`, `git tag --points-at HEAD
 * --list 'v[0-9]*.[0-9]*.[0-9]*'` detects whether a release tag already
 * points at HEAD. When it does, the Windows jobs skip green and the
 * tag-triggered release.yml run performs the single authoritative Windows
 * pass. The release run opts out via the explicit BYPASS_DEDUP env var
 * (ci.yml `bypass_release_dedup` input, set true by release.yml): inside a
 * reusable-workflow call `github.event_name` still reads `push` (the caller
 * workflow's trigger event), never `workflow_call`, so the bypass must be
 * an explicit input, not event-name sniffing. workflow_dispatch always
 * bypasses as well (full run).
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

export const RELEASE_TAG_GLOB = "v[0-9]*.[0-9]*.[0-9]*";

// Tier 0: docs/repo-meta only. Mirrors the paths-ignore list in ci.yml.
export function isDocsOnlyPath(path) {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.endsWith(".md")) return true;
  if (path === "docs" || path.startsWith("docs/")) return true;
  return (
    path === "LICENSE" ||
    path === "THIRD_PARTY_NOTICES.md" ||
    path === ".gitignore" ||
    path === ".gitattributes" ||
    path === ".editorconfig"
  );
}

// Tier 1: workflows/scripts only. Notably NOT ci.yml itself and NOT
// dependabot.yml — those stay Tier 3 fail-closed.
export function isWorkflowScriptPath(path) {
  if (typeof path !== "string" || path.length === 0) return false;
  return (
    path === ".github/workflows/release.yml" ||
    path === ".github/workflows/compatibility.yml" ||
    path.startsWith(".github/scripts/")
  );
}

const CLI_TEST_BASENAME = /^cli-.*\.test\.ts$/;
const BETA_TEST_BASENAME = /^beta.*\.test\.ts$/;

// Tier 2 eligible by path. Status is checked separately: only status "M"
// (modified) stays Tier 2; added/deleted/renamed/unknown force Tier 3.
export function isCliCodeOrTestPath(path) {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.startsWith("plugin/src/cli/")) return true;
  const slash = path.lastIndexOf("/");
  const base = slash === -1 ? path : path.slice(slash + 1);
  return CLI_TEST_BASENAME.test(base) || BETA_TEST_BASENAME.test(base);
}

// Exact translation of the dedup glob 'v[0-9]*.[0-9]*.[0-9]*' to a RegExp:
// `[0-9]` is one required digit, `*` is anything (including empty), `.`
// is a literal dot.
const RELEASE_TAG_PATTERN = /^v[0-9].*\.[0-9].*\.[0-9].*$/;

export function matchesReleaseTagPattern(tag) {
  if (typeof tag !== "string" || tag.length === 0) return false;
  return RELEASE_TAG_PATTERN.test(tag);
}

export function hasReleaseTag(tagListOutput) {
  if (typeof tagListOutput !== "string" || tagListOutput.length === 0) return false;
  return tagListOutput
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .some(matchesReleaseTagPattern);
}

// Explicit dedup bypass for the release's own verification pass
// (ci.yml `bypass_release_dedup` input -> BYPASS_DEDUP env). release.yml
// always sets it: without an explicit input the release run is
// indistinguishable from the duplicate main-push run (both read
// event=push with the tag at HEAD).
export function shouldBypassDedup(eventName, bypassDedup = false) {
  if (bypassDedup === true || bypassDedup === "true") return true;
  return eventName === "workflow_dispatch";
}

export function classifyChangedFiles(files) {
  // Unknown (null/non-array) or empty (no provable docs-only set): Tier 3
  // fail-closed. An empty array is ambiguous, not docs-only.
  if (!Array.isArray(files) || files.length === 0) return 3;
  const substantive = files.filter(
    (file) => file && !isDocsOnlyPath(file.path),
  );
  if (substantive.length === 0) return 0;
  if (substantive.every((file) => isWorkflowScriptPath(file.path))) return 1;
  if (
    substantive.every(
      (file) => isCliCodeOrTestPath(file.path) && file.status === "M",
    )
  ) {
    return 2;
  }
  return 3;
}

export function route({ eventName, files, tagListOutput, bypassDedup = false }) {
  if (shouldBypassDedup(eventName, bypassDedup)) {
    return {
      tier: 3,
      releaseTag: false,
      runChecksUnit: true,
      runRenderPack: true,
    };
  }
  const tier = classifyChangedFiles(files);
  let releaseTag = false;
  if (eventName === "push") {
    releaseTag = hasReleaseTag(tagListOutput ?? "");
  }
  let runChecksUnit = tier === 2 || tier === 3;
  let runRenderPack = tier === 3;
  if (releaseTag) {
    runChecksUnit = false;
    runRenderPack = false;
  }
  return { tier, releaseTag, runChecksUnit, runRenderPack };
}

// Parse `git diff --name-status -z` output. Rename/copy entries consume two
// paths; the old path is recorded as a deletion so a renamed-away Tier 3
// file can never hide behind a docs-only new path.
export function parseNameStatusZ(text) {
  const tokens = String(text ?? "").split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();
  const files = [];
  for (let i = 0; i < tokens.length; ) {
    const statusField = tokens[i++] ?? "";
    const kind = statusField[0] ?? "";
    if (kind === "R" || kind === "C") {
      const oldPath = tokens[i++] ?? "";
      const newPath = tokens[i++] ?? "";
      if (oldPath) files.push({ path: oldPath, status: "D" });
      if (newPath) files.push({ path: newPath, status: kind });
    } else {
      const path = tokens[i++] ?? "";
      if (path) files.push({ path, status: kind || "?" });
    }
  }
  return files;
}

const COMMIT_SHA = /^[0-9a-f]{40}$/i;
const ZERO_SHA = /^0+$/;

function readEventPayload() {
  try {
    const eventPath = process.env.GITHUB_EVENT_PATH ?? "";
    if (!eventPath) return {};
    return JSON.parse(readFileSync(eventPath, "utf8"));
  } catch {
    return {};
  }
}

function resolveDiffRange(eventName, payload) {
  if (eventName === "pull_request") {
    const base = payload?.pull_request?.base?.sha;
    const head = payload?.pull_request?.head?.sha;
    if (
      typeof base === "string" &&
      COMMIT_SHA.test(base) &&
      typeof head === "string" &&
      COMMIT_SHA.test(head)
    ) {
      return { from: base, to: head };
    }
    const baseRef = process.env.GITHUB_BASE_REF ?? "";
    if (baseRef && !/[\s~^:?*[\]\\]/.test(baseRef)) {
      return { mergeBase: baseRef };
    }
    return null;
  }
  if (eventName === "push") {
    const before = payload?.before;
    const after = payload?.after;
    if (typeof after !== "string" || !COMMIT_SHA.test(after)) return null;
    if (typeof before !== "string" || !COMMIT_SHA.test(before)) return null;
    if (ZERO_SHA.test(before)) return null; // New branch/tag: ambiguous.
    if (ZERO_SHA.test(after)) return null; // Branch deletion: nothing to run.
    return { from: before, to: after };
  }
  return null;
}

function sh(command, args) {
  return execFileSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function collectChangedFiles(eventName, payload) {
  const range = resolveDiffRange(eventName, payload);
  if (!range) return null; // Ambiguous diff: caller routes Tier 3.
  if (range.mergeBase) {
    const base = sh("git", [
      "merge-base",
      `origin/${range.mergeBase}`,
      "HEAD",
    ]).trim();
    if (!COMMIT_SHA.test(base)) return null;
    return parseNameStatusZ(sh("git", ["diff", "--name-status", "-z", base, "HEAD"]));
  }
  return parseNameStatusZ(sh("git", ["diff", "--name-status", "-z", range.from, range.to]));
}

function detectReleaseTagAtHead() {
  const output = sh("git", [
    "tag",
    "--points-at",
    "HEAD",
    "--list",
    RELEASE_TAG_GLOB,
  ]);
  return hasReleaseTag(output);
}

function writeOutputs(result) {
  const lines =
    `tier=${result.tier}\n` +
    `release_tag=${result.releaseTag ? "true" : "false"}\n` +
    `run_checks_unit=${result.runChecksUnit ? "true" : "false"}\n` +
    `run_render_pack=${result.runRenderPack ? "true" : "false"}\n`;
  const outputFile = process.env.GITHUB_OUTPUT ?? "";
  if (outputFile && !/[\r\n]/.test(outputFile)) {
    appendFileSync(outputFile, lines, "utf8");
  } else {
    process.stdout.write(lines);
  }
  process.stdout.write(
    `classify-changes: tier=${result.tier} release_tag=${result.releaseTag ? "true" : "false"} ` +
      `run_checks_unit=${result.runChecksUnit ? "true" : "false"} ` +
      `run_render_pack=${result.runRenderPack ? "true" : "false"} (${result.reason})\n`,
  );
}

function main() {
  const eventName =
    process.env.EVENT_NAME ?? process.env.GITHUB_EVENT_NAME ?? "";
  const bypassDedup =
    process.env.BYPASS_DEDUP === "true" || process.env.BYPASS_DEDUP === true;
  if (shouldBypassDedup(eventName, bypassDedup)) {
    writeOutputs({
      tier: 3,
      releaseTag: false,
      runChecksUnit: true,
      runRenderPack: true,
      reason: `${eventName || "unknown"}${bypassDedup ? " + bypass_release_dedup" : ""} bypasses routing fail-closed (full run)`,
    });
    return;
  }
  const payload = readEventPayload();
  let files = null;
  try {
    files = collectChangedFiles(eventName, payload);
  } catch {
    files = null; // Ambiguous diff: Tier 3 fail-closed, still green.
  }
  const tier = classifyChangedFiles(files);
  let releaseTag = false;
  if (eventName === "push") {
    try {
      releaseTag = detectReleaseTagAtHead();
    } catch {
      releaseTag = false; // Tag check failure must not skip CI.
    }
  }
  let runChecksUnit = tier === 2 || tier === 3;
  let runRenderPack = tier === 3;
  let reason = `event=${eventName || "unknown"} files=${files ? files.length : "ambiguous"}`;
  if (files && files.length === 0) reason += " (empty diff)";
  if (releaseTag) {
    runChecksUnit = false;
    runRenderPack = false;
    reason += " release-tag-at-HEAD (dedup: release.yml owns the Windows pass)";
  }
  writeOutputs({ tier, releaseTag, runChecksUnit, runRenderPack, reason });
}

const invokedAsScript =
  process.argv[1] &&
  import.meta.url.endsWith(
    process.argv[1].replace(/\\/g, "/").split("/").pop() ?? "",
  );
if (invokedAsScript) {
  main();
}
