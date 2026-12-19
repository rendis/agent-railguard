import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { uniqueImports } from "../../../domain/verification/vitest-config.js";

export function matchesWorkingDirectory(root: string, path: string, targets: readonly string[]): boolean {
  const file = join(root, path);
  try {
    if (!lstatSync(file).isFile()) return false;
    const entries = readdirSync(dirname(file), { withFileTypes: true });
    return uniqueImports(targets, new Map(entries.map((entry) => [entry.name, entry.isFile()])));
  } catch {
    return false;
  }
}
