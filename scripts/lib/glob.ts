// Minimal `*` / `?` wildcard matching (no glob library, no character
// classes) plus the platform classifier and default asset exclusions used by
// the release resolver. Asset names on every platform differ in case
// (`-Windows.zip` vs `-windows.zip`), so matching is case-insensitive.

import { PLATFORMS, type Platform } from "./types.js";

/** Iterative wildcard match with backtracking; `*` = any run, `?` = one char. */
export function wildcardMatch(pattern: string, value: string, caseInsensitive = true): boolean {
  const p = caseInsensitive ? pattern.toLowerCase() : pattern;
  const v = caseInsensitive ? value.toLowerCase() : value;
  let pi = 0;
  let vi = 0;
  let starIndex = -1;
  let matchIndex = 0;
  while (vi < v.length) {
    const pc = pi < p.length ? (p[pi] as string) : "";
    if (pc === "?" || pc === v[vi]) {
      pi += 1;
      vi += 1;
    } else if (pc === "*") {
      starIndex = pi;
      matchIndex = vi;
      pi += 1;
    } else if (starIndex !== -1) {
      pi = starIndex + 1;
      matchIndex += 1;
      vi = matchIndex;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") {
    pi += 1;
  }
  return pi === p.length;
}

function tokensOf(lowerName: string): Set<string> {
  return new Set(lowerName.split(/[^a-z0-9]+/).filter((token) => token.length > 0));
}

/**
 * Best-effort platform guess from a file name alone. Used only where no
 * release-policy pattern gives the platform (seeded upstream assets,
 * classification fallbacks). Returns null when the name says nothing.
 * Order matters: .apk/.ipa are unambiguous, "macos" must beat any stray
 * "win" substring, and `win32`/`win64` are taken as Windows.
 */
export function classifyPlatform(fileName: string): Platform | null {
  const lower = fileName.toLowerCase();
  const tokens = tokensOf(lower);
  if (lower.endsWith(".apk") || tokens.has("android")) {
    return "android";
  }
  if (lower.endsWith(".ipa") || tokens.has("ios") || tokens.has("iphone") || tokens.has("ipad")) {
    return "ios";
  }
  if (
    tokens.has("macos") ||
    tokens.has("darwin") ||
    tokens.has("osx") ||
    tokens.has("mac") ||
    lower.includes("macos")
  ) {
    return "macos";
  }
  if (
    tokens.has("windows") ||
    tokens.has("win32") ||
    tokens.has("win64") ||
    tokens.has("win") ||
    lower.includes("win32") ||
    lower.includes("win64") ||
    lower.endsWith(".exe") ||
    lower.endsWith(".msi")
  ) {
    return "windows";
  }
  if (tokens.has("linux") || tokens.has("appimage") || lower.endsWith(".appimage")) {
    return "linux";
  }
  return null;
}

// Whole-word exclusion tokens checked on the tokenised file name, so a game
// called "Resource Rush" is not dropped for containing "source" inside
// "resource". Covers source archives, debug builds and symbol packages,
// which are never the playable portable file. (GitHub's auto-generated
// source archives are not release assets and never reach this code.)
const DEFAULT_EXCLUDE_TOKENS = new Set([
  "source",
  "sources",
  "sourcecode",
  "debug",
  "symbols",
  "symbol",
  "pdb",
]);

export function isDefaultExcluded(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (lower.includes("sourcecode")) {
    return true;
  }
  const tokens = tokensOf(lower);
  for (const token of DEFAULT_EXCLUDE_TOKENS) {
    if (tokens.has(token)) {
      return true;
    }
  }
  return false;
}

/** Canonical platform ordering used everywhere output must be stable. */
export function platformOrder(platform: Platform): number {
  return PLATFORMS.indexOf(platform);
}
