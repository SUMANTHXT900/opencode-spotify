import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyChangedFiles,
  hasReleaseTag,
  matchesReleaseTagPattern,
  parseNameStatusZ,
  route,
  shouldBypassDedup,
} from "./classify-changes.mjs";

const M = (path) => ({ path, status: "M" });
const A = (path) => ({ path, status: "A" });
const D = (path) => ({ path, status: "D" });

test("Tier 0: docs and repo-meta only (any status)", () => {
  assert.equal(
    classifyChangedFiles([
      M("README.md"),
      M("docs/USER_GUIDE.md"),
      M("docs/nested/deep.md"),
      A("docs/NEW.md"),
      D("OLD.md"),
      M("LICENSE"),
      M("THIRD_PARTY_NOTICES.md"),
      M(".gitignore"),
      M(".gitattributes"),
      M(".editorconfig"),
    ]),
    0,
  );
  assert.equal(classifyChangedFiles([M("plugin/README.md")]), 0);
});

test("Tier 1: release/compat workflows and CI scripts only", () => {
  assert.equal(
    classifyChangedFiles([M(".github/workflows/release.yml")]),
    1,
  );
  assert.equal(
    classifyChangedFiles([
      M(".github/workflows/release.yml"),
      M(".github/workflows/compatibility.yml"),
      M(".github/scripts/validate-release-policy.mjs"),
      A(".github/scripts/new-tool.mjs"),
    ]),
    1,
  );
});

test("Tier 3: ci.yml, dependabot and unknown workflows stay full", () => {
  assert.equal(classifyChangedFiles([M(".github/workflows/ci.yml")]), 3);
  assert.equal(classifyChangedFiles([M(".github/dependabot.yml")]), 3);
  assert.equal(classifyChangedFiles([A(".github/workflows/other.yml")]), 3);
  assert.equal(
    classifyChangedFiles([
      M(".github/workflows/release.yml"),
      M(".github/workflows/ci.yml"),
    ]),
    3,
  );
});

test("Tier 2: modified CLI code or CLI unit tests only", () => {
  assert.equal(classifyChangedFiles([M("plugin/src/cli/setup.ts")]), 2);
  assert.equal(
    classifyChangedFiles([
      M("plugin/src/cli/ui/menu.ts"),
      M("plugin/tests/cli-opencode.test.ts"),
      M("plugin/tests/beta-update.test.ts"),
      M("README.md"),
    ]),
    2,
  );
  assert.equal(classifyChangedFiles([M("plugin/tests/cli-versions.test.ts")]), 2);
  assert.equal(classifyChangedFiles([M("beta-compare.test.ts")]), 2);
});

test("Tier 3: added/deleted/renamed CLI files fail closed", () => {
  assert.equal(classifyChangedFiles([A("plugin/src/cli/setup.ts")]), 3);
  assert.equal(classifyChangedFiles([D("plugin/src/cli/setup.ts")]), 3);
  assert.equal(
    classifyChangedFiles([{ path: "plugin/src/cli/setup.ts", status: "R" }]),
    3,
  );
  assert.equal(classifyChangedFiles([A("plugin/tests/cli-new.test.ts")]), 3);
  assert.equal(
    classifyChangedFiles([
      M("plugin/src/cli/setup.ts"),
      A("plugin/src/cli/extra.ts"),
    ]),
    3,
  );
});

test("Tier 3: player/TUI/bridge, manifests, scripts and mixed changes", () => {
  assert.equal(classifyChangedFiles([M("plugin/src/services/playback.ts")]), 3);
  assert.equal(classifyChangedFiles([M("plugin/src/tui.tsx")]), 3);
  assert.equal(
    classifyChangedFiles([M("plugin/spicetify/opencode-spotify-bridge.js")]),
    3,
  );
  assert.equal(classifyChangedFiles([M("plugin/package.json")]), 3);
  assert.equal(classifyChangedFiles([M("plugin/package-lock.json")]), 3);
  assert.equal(
    classifyChangedFiles([M("plugin/scripts/verify-package.mjs")]),
    3,
  );
  assert.equal(
    classifyChangedFiles([
      M(".github/workflows/release.yml"),
      M("plugin/src/cli/setup.ts"),
    ]),
    3,
  );
  assert.equal(
    classifyChangedFiles([M("plugin/src/cli/setup.ts"), M("plugin/src/index.ts")]),
    3,
  );
});

test("Tier 3: empty, ambiguous and unknown inputs fail closed", () => {
  assert.equal(classifyChangedFiles([]), 3);
  assert.equal(classifyChangedFiles(null), 3);
  assert.equal(classifyChangedFiles(undefined), 3);
  assert.equal(classifyChangedFiles([{ path: "plugin/src/cli/a.ts", status: "?" }]), 3);
  assert.equal(classifyChangedFiles([{ path: "plugin/src/cli/a.ts", status: "U" }]), 3);
  assert.equal(classifyChangedFiles([{ path: "", status: "M" }]), 3);
});

test("release-tag pattern matches the dedup glob v[0-9]*.[0-9]*.[0-9]*", () => {
  for (const tag of ["v0.6.0", "v0.6.1", "v10.20.30", "v0.6.0-beta.4", "v0.6.0-beta.10", "v0.6.0+build"]) {
    // "+build" matches: the dedup glob is intentionally loose (release.yml
    // only ever pushes strict vX.Y.Z / vX.Y.Z-beta.N tags, so git never
    // lists anything odder than this).
    assert.equal(matchesReleaseTagPattern(tag), true, tag);
  }
  for (const tag of ["", "main", "latest", "v0.6", "0.6.0", "vX", "release/v0.6.0", "v1.2.x"]) {
    assert.equal(matchesReleaseTagPattern(tag), false, tag);
  }
});

test("hasReleaseTag scans multi-line git tag output", () => {
  assert.equal(hasReleaseTag("v0.6.1\n"), true);
  assert.equal(hasReleaseTag("v0.6.0-beta.4\nv0.6.0\n"), true);
  assert.equal(hasReleaseTag(""), false);
  assert.equal(hasReleaseTag("\n"), false);
  assert.equal(hasReleaseTag("some-tag\nnightly\n"), false);
  assert.equal(hasReleaseTag(null), false);
});

test("dedup bypass is explicit: bypass flag forces full run, dispatch bypasses, push does not", () => {
  // The release's own verification pass sets bypass_release_dedup (BYPASS_DEDUP):
  // inside a reusable call github.event_name still reads `push`, so the
  // bypass must be an explicit flag, not event-name sniffing.
  assert.equal(shouldBypassDedup("push", true), true);
  assert.equal(shouldBypassDedup("push", "true"), true);
  assert.equal(shouldBypassDedup("workflow_dispatch"), true);
  assert.equal(shouldBypassDedup("workflow_call"), false);
  for (const event of ["push", "pull_request", "schedule", "", undefined]) {
    assert.equal(shouldBypassDedup(event), false, String(event));
    assert.equal(shouldBypassDedup(event, false), false, String(event));
  }
});

test("route: push with a release tag at HEAD skips Windows (dedup)", () => {
  const routed = route({
    eventName: "push",
    files: [M("plugin/src/services/playback.ts")],
    tagListOutput: "v0.6.1\n",
  });
  assert.equal(routed.tier, 3);
  assert.equal(routed.releaseTag, true);
  assert.equal(routed.runChecksUnit, false);
  assert.equal(routed.runRenderPack, false);
});

test("route: push without a release tag follows the tier", () => {
  const cli = route({
    eventName: "push",
    files: [M("plugin/src/cli/setup.ts")],
    tagListOutput: "",
  });
  assert.deepEqual(
    [cli.tier, cli.releaseTag, cli.runChecksUnit, cli.runRenderPack],
    [2, false, true, false],
  );
  const full = route({
    eventName: "push",
    files: [M("plugin/src/index.ts")],
    tagListOutput: "",
  });
  assert.deepEqual(
    [full.tier, full.releaseTag, full.runChecksUnit, full.runRenderPack],
    [3, false, true, true],
  );
  const workflows = route({
    eventName: "push",
    files: [M(".github/workflows/release.yml")],
    tagListOutput: "",
  });
  assert.deepEqual(
    [workflows.tier, workflows.releaseTag, workflows.runChecksUnit, workflows.runRenderPack],
    [1, false, false, false],
  );
});

test("route: pull_request never dedups on tags; dispatch runs full", () => {
  const pr = route({
    eventName: "pull_request",
    files: [M("plugin/src/cli/setup.ts")],
    tagListOutput: "v0.6.1\n",
  });
  assert.equal(pr.releaseTag, false);
  assert.equal(pr.tier, 2);
  assert.equal(pr.runChecksUnit, true);
  assert.equal(pr.runRenderPack, false);
  const dispatched = route({ eventName: "workflow_dispatch", files: [], tagListOutput: "" });
  assert.deepEqual(
    [dispatched.tier, dispatched.releaseTag, dispatched.runChecksUnit, dispatched.runRenderPack],
    [3, false, true, true],
    "workflow_dispatch",
  );
  const ambiguous = route({ eventName: "push", files: null, tagListOutput: "" });
  assert.deepEqual(
    [ambiguous.tier, ambiguous.runChecksUnit, ambiguous.runRenderPack],
    [3, true, true],
  );
});

test("route: push with release tag at HEAD + bypass forces full Tier 3 (v0.6.1 release regression)", () => {
  // v0.6.1 tag run read event=push with the tag at HEAD: without the
  // explicit bypass both Windows jobs skipped and publish found no
  // release-candidate artifact. release.yml now sets bypass_release_dedup.
  const bypassed = route({
    eventName: "push",
    files: [M("plugin/src/services/playback.ts")],
    tagListOutput: "v0.6.1\n",
    bypassDedup: true,
  });
  assert.deepEqual(
    [bypassed.tier, bypassed.releaseTag, bypassed.runChecksUnit, bypassed.runRenderPack],
    [3, false, true, true],
  );
  // Same shape without the flag still dedups (the main-push duplicate skips).
  const deduped = route({
    eventName: "push",
    files: [M("plugin/src/services/playback.ts")],
    tagListOutput: "v0.6.1\n",
  });
  assert.deepEqual(
    [deduped.tier, deduped.releaseTag, deduped.runChecksUnit, deduped.runRenderPack],
    [3, true, false, false],
  );
});

test("parseNameStatusZ handles renames as delete plus renamed entry", () => {
  assert.deepEqual(parseNameStatusZ("M\0docs/a.md\0"), [
    { path: "docs/a.md", status: "M" },
  ]);
  assert.deepEqual(
    parseNameStatusZ("R100\0plugin/src/cli/old.ts\0plugin/src/cli/new.ts\0"),
    [
      { path: "plugin/src/cli/old.ts", status: "D" },
      { path: "plugin/src/cli/new.ts", status: "R" },
    ],
  );
  assert.deepEqual(parseNameStatusZ(""), []);
});
