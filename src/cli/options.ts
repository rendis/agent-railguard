import { resolve } from "node:path";
import type { Command } from "commander";
import type { GitHook } from "../application/verification-service.js";
import type { CatalogComponent } from "../domain/catalog/model.js";
import {
  componentRef,
  harnessTargetId,
  languageId,
  type ComponentRef,
  type HarnessTargetId,
  type LanguageId,
} from "../domain/shared/types.js";
import { compareUtf8 } from "../shared/compare-utf8.js";
import { errorMessage } from "../shared/error-message.js";
import { CommandInputError, type InputAssignment } from "./command-runner.js";
import type { OutputFormat } from "./output.js";

export function addFormat(command: Command): Command {
  return command.option("--format <format>", "output format (text|json)", "text");
}

export function outputFormat(options: Readonly<Record<string, unknown>>): OutputFormat {
  if (options.plain === true) return "text";
  const value = String(options.format ?? "text");
  if (value !== "text" && value !== "json") {
    throw new CommandInputError(`Unsupported output format: ${value}`);
  }
  return value;
}

export function gitHookFrom(options: Readonly<Record<string, unknown>>): GitHook | undefined {
  if (options.gitHook === undefined) return undefined;
  const value = String(options.gitHook);
  if (value !== "pre-commit" && value !== "pre-push") {
    throw new CommandInputError("--git-hook must be pre-commit or pre-push");
  }
  return value;
}

export function baseFrom(options: Readonly<Record<string, unknown>>): string | undefined {
  return options.base === undefined ? undefined : requiredString(options.base, "--base");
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

/** The one thing `update` or `sync` was asked to do. */
export function changeAction(
  command: "sync" | "update",
  options: Readonly<Record<string, unknown>>,
): "check" | "plan" | "apply" {
  const selected = [Boolean(options.check), Boolean(options.planOnly), Boolean(options.yes)];
  if (selected.filter(Boolean).length !== 1) {
    throw new CommandInputError(
      `${command} needs exactly one of --check, --plan-only or --yes.`,
      "--check says whether there is something to update, --plan-only shows the changes and --yes applies them." +
        (command === "update" ? " To update the railguard command itself, run: railguard self-update" : ""),
    );
  }
  return selected[0] ? "check" : selected[1] ? "plan" : "apply";
}

export function parseComponent(value: string): ComponentRef {
  try {
    return componentRef(value);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new CommandInputError(error.message, "Use TYPE:NAME, for example skill:testing. Run railguard catalog list for available components.");
  }
}

export function parseRefs(value: unknown): readonly ComponentRef[] {
  return canonicalStrings(asStringArray(value).map(parseComponent));
}

export function parseTargets(value: unknown): readonly HarnessTargetId[] {
  const targets = canonicalStrings(asStringArray(value).map(harnessTargetId));
  if (targets.length === 0) throw new CommandInputError("At least one harness target is required");
  return targets;
}

/** `--repositories` alone gives no language, and leaving it out keeps the scope the project has. */
export function parseRepositories(value: unknown): readonly LanguageId[] | undefined {
  if (value === undefined) return undefined;
  try {
    return value === true ? [] : canonicalStrings(asStringArray(value).map((name) => languageId(name.toLowerCase())));
  } catch (error) {
    throw new CommandInputError(errorMessage(error), "Name languages, for example --repositories go typescript.");
  }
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
    const ref = parseComponent(source.slice(0, dot));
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
    quality: "verification-profile",
    "verification-profile": "verification-profile",
    automation: "git-gate",
    "git-gate": "git-gate",
    pack: "pack",
    packs: "pack",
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

function requiredString(value: unknown, option: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CommandInputError(`${option} requires a non-empty path`);
  }
  return value;
}
