// ISS-5: beta-channel update checks use proper SemVer precedence. A stable
// install never reports an older beta (0.6.0-beta.4 < 0.6.0) as available;
// only a beta newer than the installed version is advertised.
import { test } from "node:test";
import assert from "node:assert/strict";
import { describePluginUpdate, shouldAdvertiseBeta } from "../src/cli/update-plan.ts";
import { pluginUpdateLine } from "../src/cli/setup.ts";

test("shouldAdvertiseBeta follows SemVer precedence, not string comparison", () => {
  // 0.6.0 stable outranks 0.6.0-beta.4: never advertised.
  assert.equal(shouldAdvertiseBeta("0.6.0", "0.6.0-beta.4"), false);
  // 0.6.1-beta.1 is newer than 0.6.0: advertised.
  assert.equal(shouldAdvertiseBeta("0.6.0", "0.6.1-beta.1"), true);
  assert.equal(shouldAdvertiseBeta("0.6.0", "0.6.0"), false);
  assert.equal(shouldAdvertiseBeta("0.6.0", null), false);
  assert.equal(shouldAdvertiseBeta(null, "0.6.1-beta.1"), false);
  assert.equal(shouldAdvertiseBeta("0.6.0-beta.4", "0.6.0"), true);
});

test("stable 0.6.0 does not advertise the older 0.6.0-beta.4", () => {
  const info = describePluginUpdate("0.6.0", "0.6.0", "0.6.0-beta.4");
  assert.equal(info.status, "current");
  assert.equal(info.target, null);
  assert.equal(pluginUpdateLine("0.6.0", info), "0.6.0 (current)");
});

test("stable 0.6.0 advertises the newer 0.6.1-beta.1", () => {
  const info = describePluginUpdate("0.6.0", "0.6.0", "0.6.1-beta.1");
  assert.equal(info.status, "current");
  assert.equal(info.target, null);
  assert.equal(pluginUpdateLine("0.6.0", info), "0.6.0 (current; beta 0.6.1-beta.1 available)");
});
