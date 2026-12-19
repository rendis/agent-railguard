import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Command } from "commander";
import type { StopHookHarness } from "../application/agent-stop-hook.js";
import type { GitHook } from "../application/verification-service.js";
import type { CatalogComponent } from "../domain/catalog/model.js";
import {
  componentRef,
  harnessTargetId,
  type ComponentRef,
  type HarnessTargetId,
} from "../domain/shared/types.js";
import { compareUtf8 } from "../shared/compare-utf8.js";
import { errorMessage } from "../shared/error-message.js";
import { CommandInputError, type InputAssignment } from "./command-runner.js";
import type { OutputFormat } from "./output.js";

export function addFormat(
  command: Command,
  supported: readonly OutputFormat[] = ["text", "json", "ndjson"],
): Command {
  return command.option(
    "--format <format>",
    `output format (${supported.join("|")})`,
    supported[0],
  );
}

export function addReadOptions(command: Command): Command {
  return addFormat(command);
}

export function outputFormat(
  options: Readonly<Record<string, unknown>>,
  supported: readonly OutputFormat[] = ["text", "json", "ndjson"],
): OutputFormat {
  if (options.plain === true) return "text";
  const value = String(options.format ?? "text");
  if (!(supported as readonly string[]).includes(value)) {
    throw new CommandInputError(`Unsupported output format: ${value}`);
  }
  return value as OutputFormat;
}

export function pullRequestFrom(options: Readonly<Record<string, unknown>>): number | undefined {
  if (options.pullRequest === undefined) return undefined;
  const value = requiredString(options.pullRequest, "--pull-request");
  if (!/^[1-9][0-9]{0,8}$/u.test(value)) throw new CommandInputError("--pull-request must be a pull request number");
  return Number(value);
}

export function gitHookFrom(options: Readonly<Record<string, unknown>>): GitHook | undefined {
  if (options.gitHook === undefined) return undefined;
  if (options.changed !== true) throw new CommandInputError("--git-hook requires --changed");
  const value = String(options.gitHook);
  if (value !== "pre-commit" && value !== "commit-msg" && value !== "pre-push") {
    throw new CommandInputError("--git-hook must be pre-commit, commit-msg or pre-push");
  }
  return value;
}

/** The commit-msg hook judges with the message Git is about to record. */
export async function commitMessageFrom(options: Readonly<Record<string, unknown>>, gitHook: GitHook | undefined): Promise<string | undefined> {
  if (gitHook === "commit-msg" && options.commitMessage === undefined) throw new CommandInputError("--git-hook commit-msg requires --commit-message");
  if (options.commitMessage === undefined) return undefined;
  if (gitHook !== "commit-msg") throw new CommandInputError("--commit-message requires --git-hook commit-msg");
  const file = requiredString(options.commitMessage, "--commit-message");
  try {
    return await readFile(resolve(file), "utf8");
  } catch (error) {
    throw new CommandInputError(`Cannot read the commit message ${file}: ${errorMessage(error)}`);
  }
}

export function baseFrom(options: Readonly<Record<string, unknown>>): string | undefined {
  return options.base === undefined ? undefined : requiredString(options.base, "--base");
}

export function hookHarness(value: unknown): StopHookHarness {
  const harness = String(value);
  if (harness !== "claude-code" && harness !== "codex" && harness !== "cursor") {
    throw new CommandInputError(`Unsupported hook harness: ${harness}`);
  }
  return harness;
}

export function rootFrom(options: Readonly<Record<string, unknown>>): string {
  return resolve(String(options.cwd ?? process.cwd()));
}

export function sourceFrom(options: Readonly<Record<string, unknown>>): string | undefined {
  if (options.source === undefined) return undefined;
  return resolve(requiredString(options.source, "--source"));
}

export function mutationApproval(options: Readonly<Record<string, unknown>>): boolean {
  const planOnly = Boolean(options.planOnly);
  const yes = Boolean(options.yes);
  if (planOnly === yes) {
    throw new CommandInputError("Specify exactly one of --plan-only or --yes");
  }
  return yes;
}

export function syncAction(
  options: Readonly<Record<string, unknown>>,
): "check" | "plan" | "apply" {
  const selected = [Boolean(options.check), Boolean(options.planOnly), Boolean(options.yes)];
  if (selected.filter(Boolean).length !== 1) {
    throw new CommandInputError("sync requires exactly one of --check, --plan-only or --yes");
  }
  return selected[0] ? "check" : selected[1] ? "plan" : "apply";
}

export function parseRefs(value: unknown): readonly ComponentRef[] {
  return canonicalStrings(asStringArray(value).map(componentRef));
}

export function parseTargets(value: unknown): readonly HarnessTargetId[] {
  const targets = canonicalStrings(asStringArray(value).map(harnessTargetId));
  if (targets.length === 0) throw new CommandInputError("At least one harness target is required");
  return targets;
}

export function parseAssignments(value: unknown): readonly InputAssignment[] {
  const assignments = asStringArray(value).map((source) => {
    const equals = source.indexOf("=");
    const dot = source.lastIndexOf(".", equals);
    if (equals <= 0 || dot <= 0 || dot >= equals - 1) {
      throw new CommandInputError(
        `Invalid --set assignment ${source}; expected COMPONENT.INPUT=JSON`,
      );
    }
    const ref = componentRef(source.slice(0, dot));
    const input = source.slice(dot + 1, equals);
    if (!/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(input)) {
      throw new CommandInputError(`Invalid component input ID: ${input}`);
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(source.slice(equals + 1)) as unknown;
    } catch {
      throw new CommandInputError(`Input ${ref}.${input} must contain valid JSON`);
    }
    if (
      !Array.isArray(decoded) ||
      decoded.length === 0 ||
      decoded.some((entry) => typeof entry !== "string")
    ) {
      throw new CommandInputError(`Input ${ref}.${input} must be a non-empty JSON string array`);
    }
    return Object.freeze({ ref, input, values: Object.freeze([...decoded] as string[]) });
  });
  const keys = assignments.map((entry) => `${entry.ref}.${entry.input}`);
  if (new Set(keys).size !== keys.length) {
    throw new CommandInputError("Each component input may be assigned only once");
  }
  return Object.freeze(assignments);
}

export function parseCatalogKind(value: string): CatalogComponent["kind"] {
  const aliases: Readonly<Record<string, CatalogComponent["kind"]>> = {
    skill: "skill",
    skills: "skill",
    mcp: "mcp-integration",
    "mcp-integration": "mcp-integration",
    quality: "verification-profile",
    "verification-profile": "verification-profile",
    automation: "git-gate",
    "git-gate": "git-gate",
    pack: "pack",
    packs: "pack",
    agent: "agent",
    agents: "agent",
    "agent-hook": "agent-hook",
  };
  const kind = aliases[value];
  if (kind === undefined) throw new CommandInputError(`Unknown catalog type: ${value}`);
  return kind;
}

function asStringArray(value: unknown): string[] {
  if (value === undefined) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return [...value] as string[];
  }
  throw new CommandInputError("Expected one or more string values");
}

function canonicalStrings<Value extends string>(values: readonly Value[]): readonly Value[] {
  return Object.freeze([...new Set(values)].sort(compareUtf8));
}

export function requiredString(value: unknown, option: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CommandInputError(`${option} requires a non-empty path`);
  }
  return value;
}

export function optionalString(value: unknown): string | null {
  return value === undefined ? null : requiredString(value, "--out");
}
