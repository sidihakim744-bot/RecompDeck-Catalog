// Filesystem and CLI helpers shared by every script. Paths are resolved
// from this file's location (scripts/lib/ -> repo root), so the scripts
// work from any current directory, in CI and locally alike.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DATA_DIR = path.join(ROOT, "data");
export const SCHEMA_DIR = path.join(ROOT, "schema");

export function dataPath(...parts: string[]): string {
  return path.join(DATA_DIR, ...parts);
}

export function readJsonFile<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** Deterministic writer: 2-space JSON + trailing newline, parents created. */
export function writeJsonFile(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function fileExists(file: string): boolean {
  return existsSync(file);
}

export interface CliArgs {
  flags: Set<string>;
  options: Map<string, string>;
}

const DEFAULT_VALUE_FLAGS = ["limit", "ids", "input", "url"];

/**
 * Parse `--flag`, `--flag value` and `--flag=value`. Only the known value
 * flags consume the following token, so `--dry-run` never swallows a path.
 */
export function parseArgs(argv: string[], valueFlags: string[] = DEFAULT_VALUE_FLAGS): CliArgs {
  const valueSet = new Set(valueFlags);
  const flags = new Set<string>();
  const options = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (!arg.startsWith("--") || arg === "--") {
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    if (eq !== -1) {
      options.set(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    if (valueSet.has(body)) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        options.set(body, next);
        i += 1;
        continue;
      }
      options.set(body, "");
      continue;
    }
    flags.add(body);
  }
  return { flags, options };
}
