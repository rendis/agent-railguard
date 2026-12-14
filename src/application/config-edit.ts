import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isLimitConfig, verifiedLimitEdit } from "../domain/verification/limit-config.js";
import { maxConfigBytes } from "../domain/verification/change-guard.js";
import { isVitestConfig, uniqueImports, vitestEdit } from "../domain/verification/vitest-config.js";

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

/** Only preview a single, exact edit. Unsupported tools, moves and partial patches stay protected. */
export function safeConfigEdit(root: string, path: string, source: string, goComplexityRanges: readonly string[]): boolean {
  const limitConfig = isLimitConfig(path);
  if (!limitConfig && !isVitestConfig(path)) return false;
  try {
    const file = join(root, path);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > maxConfigBytes) return false;
    const before = readFileSync(file, "utf8");
    const { tool_name, tool_input } = JSON.parse(source);
    const after = preview(before, tool_name, tool_input);
    if (after === null) return false;
    if (limitConfig) return verifiedLimitEdit(path, before, after, goComplexityRanges);
    const targets = vitestEdit(path, before, after);
    return targets !== null && matchesWorkingDirectory(root, path, targets);
  } catch {
    return false;
  }
}

function preview(before: string, tool: string, input: Record<string, unknown>): string | null {
  if (input.edits !== undefined) return null;
  if (tool === "Write" && typeof input.content === "string") return input.content;
  if (tool === "Edit" && typeof input.old_string === "string" && typeof input.new_string === "string") {
    return replaceOnce(before, input.old_string, input.new_string);
  }
  if (tool !== "apply_patch" || typeof input.command !== "string") return null;
  const lines = input.command.trimEnd().split("\n");
  if (lines[0] !== "*** Begin Patch" || !lines[1]?.startsWith("*** Update File: ")
    || lines[2] !== "@@" || lines.at(-1) !== "*** End Patch") return null;
  const hunk = lines.slice(3, -1);
  if (!hunk.every((line) => /^[ +\-]/u.test(line))) return null;
  const side = (omit: string) => hunk.filter((line) => !line.startsWith(omit)).map((line) => line.slice(1)).join("\n");
  const result = replaceOnce("\n" + before + "\n", "\n" + side("+") + "\n", "\n" + side("-") + "\n");
  return result?.slice(1, -1) ?? null;
}

function replaceOnce(text: string, old: string, replacement: string): string | null {
  const index = text.indexOf(old);
  if (!old || index < 0 || text.lastIndexOf(old) !== index) return null;
  return text.slice(0, index) + replacement + text.slice(index + old.length);
}
