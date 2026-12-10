// Asset selection: wildcard matching, platform classification and the
// default source/debug/symbols exclusions, against release-shaped fixtures.

import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyPlatform, isDefaultExcluded, wildcardMatch } from "../scripts/lib/glob.js";
import { selectReleaseAssets } from "../scripts/lib/github.js";
import type { ReleaseAsset, ReleasePolicy } from "../scripts/lib/types.js";

function asset(name: string): ReleaseAsset {
  return {
    name,
    size: 1000,
    digest: null,
    browser_download_url: `https://example.invalid/${name}`,
    platform: null,
  };
}

test("wildcardMatch handles * and ? substrings", () => {
  assert.equal(wildcardMatch("*.zip", "Game-Windows.zip"), true);
  assert.equal(wildcardMatch("Game-*-Windows.zip", "Game-v1.2-Windows.zip"), true);
  assert.equal(wildcardMatch("Game-*-Windows.zip", "Game-v1.2-Linux.zip"), false);
  assert.equal(wildcardMatch("Game-?.zip", "Game-1.zip"), true);
  assert.equal(wildcardMatch("Game-?.zip", "Game-12.zip"), false);
  assert.equal(wildcardMatch("*", "anything at all"), true);
});

test("wildcardMatch is case-insensitive by default", () => {
  assert.equal(wildcardMatch("*-windows.zip", "Game-WINDOWS.ZIP"), true);
  assert.equal(wildcardMatch("*-windows.zip", "Game-WINDOWS.ZIP", false), false);
});

test("classifyPlatform recognises the usual naming shapes", () => {
  assert.equal(classifyPlatform("Game-1.0-android-arm64.apk"), "android");
  assert.equal(classifyPlatform("Game-v1-macOS-arm64.zip"), "macos");
  assert.equal(classifyPlatform("Game-v1-win32-x86_64.zip"), "windows");
  assert.equal(classifyPlatform("Game-v1-Linux-x86_64.AppImage"), "linux");
  assert.equal(classifyPlatform("Game-v1-IPA.ipa"), "ios");
  assert.equal(classifyPlatform("README.md"), null);
});

test("source, debug and symbols files are excluded by default", () => {
  assert.equal(isDefaultExcluded("Game-source.zip"), true);
  assert.equal(isDefaultExcluded("Game-v1-Windows-debug.zip"), true);
  assert.equal(isDefaultExcluded("Game-Symbols.zip"), true);
  assert.equal(isDefaultExcluded("Game-v1-Windows-x64.zip"), false);
  // "resource" ends with "source" but is not the source token.
  assert.equal(isDefaultExcluded("Resource-Pack.zip"), false);
});

test("selectReleaseAssets assigns platforms and drops excluded files", () => {
  const assets = [
    asset("Game-v1-Windows-x64.zip"),
    asset("Game-v1-Linux-x64.tar.gz"),
    asset("Game-v1-Linux-arm64.AppImage"),
    asset("Game-1.0-android-arm64.apk"),
    asset("Game-source.zip"),
    asset("Game-v1-Windows-debug.zip"),
    asset("Game-Symbols.zip"),
    asset("checksums.txt"),
  ];
  const policy: ReleasePolicy = {
    match: {
      windows: ["*-Windows-*.zip"],
      linux: ["*-Linux-*"],
      android: ["*.apk"],
    },
    exclude: [],
  };
  const selected = selectReleaseAssets(assets, policy);
  assert.deepEqual(
    selected.map((selectedAsset) => selectedAsset.name),
    [
      "Game-v1-Windows-x64.zip",
      "Game-v1-Linux-arm64.AppImage",
      "Game-v1-Linux-x64.tar.gz",
      "Game-1.0-android-arm64.apk",
    ],
  );
  assert.deepEqual(
    selected.map((selectedAsset) => selectedAsset.platform),
    ["windows", "linux", "linux", "android"],
  );
});

test("policy exclusions remove matching files even when a pattern matches", () => {
  const assets = [asset("Game-v1-Linux-x64.tar.gz"), asset("Game-v1-Linux-arm64.tar.gz")];
  const policy: ReleasePolicy = {
    match: { linux: ["*-Linux-*"] },
    exclude: ["*-arm64*"],
  };
  const selected = selectReleaseAssets(assets, policy);
  assert.deepEqual(
    selected.map((selectedAsset) => selectedAsset.name),
    ["Game-v1-Linux-x64.tar.gz"],
  );
});
