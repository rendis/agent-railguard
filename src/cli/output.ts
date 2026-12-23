import { randomUUID } from "node:crypto";
import { encodePublicResult } from "../application/serialization/public-contracts.js";
import { harnessSummary } from "../interaction/session-views.js";
import type { DiagnosticView, InteractionEvent, InteractionTask } from "../interaction/model.js";
import type { CommandName } from "../interaction/public-output.js";
import type { CommandResultEnvelope } from "./command-result.js";
import { exitCodeForVerdict } from "./exit-codes.js";

export type OutputFormat = "text" | "json";

export function renderResult(result: CommandResultEnvelope, format: OutputFormat): string {
  return format === "json" ? encodePublicResult(result) : renderHumanResult(result);
}

export function renderProgress(event: InteractionEvent): string | null {
  if (event.type !== "task") return null;
  const suffix =
    event.task.current === undefined || event.task.total === undefined
      ? ""
      : ` ${event.task.current}/${event.task.total}`;
  return `${taskMark(event.task.state)} ${event.task.label}${suffix} — ${event.task.detail ?? event.task.state}\n`;
}

export const correctInputStep = "Run railguard --help or the command-specific --help and correct the input.";

export function invalidInputResult(
  command: CommandName,
  message: string,
  nextStep: string = correctInputStep,
): CommandResultEnvelope {
  return errorResult(command, "INVALID_INPUT", "cli.input-invalid", message, nextStep);
}

export function internalErrorResult(
  command: CommandName,
  message: string,
): CommandResultEnvelope {
  return errorResult(
    command,
    "INTERNAL_ERROR",
    "cli.internal-error",
    message,
    "Report the diagnostic if it persists.",
  );
}

function errorResult(
  command: CommandName,
  verdict: "INVALID_INPUT" | "INTERNAL_ERROR",
  code: string,
  message: string,
  action: string,
): CommandResultEnvelope {
  const diagnostic: DiagnosticView = Object.freeze({
    code,
    severity: "failed",
    location: null,
    message,
    evidence: Object.freeze([]),
    impact: "No repository mutation was attempted.",
    action,
  });
  return Object.freeze({
    schema: "railguard/command-result/v1",
    type: "result",
    command,
    operation_id: randomUUID(),
    verdict,
    exit_code: exitCodeForVerdict(verdict),
    repository: null,
    direct_selections: Object.freeze([]),
    components: Object.freeze([]),
    plan: null,
    receipt: null,
    data: null,
    diagnostics: Object.freeze([diagnostic]),
  });
}

function renderHumanResult(result: CommandResultEnvelope): string {
  const lines = [
    `Railguard · ${result.command}`,
    `Verdict: ${result.verdict}`,
  ];
  if (result.repository !== null) {
    lines.push(`Repository: ${result.repository.root}`);
    lines.push(result.repository.scope === "repositories" ? "Checks: the repositories below this one"
      : `Stack: ${result.repository.languages.join(", ") || "not detected"}`);
    lines.push(
      `State: ${result.repository.management} · ${result.repository.integrity} · ${result.repository.readiness}`,
    );
    if (result.data?.kind === "status") {
      const { harnesses, installed_targets, management } = result.repository;
      lines.push(`Harnesses: ${harnessSummary(harnesses, installed_targets, management !== "uninitialized").join(" · ")}`);
      lines.push(`Recommended: ${result.data.recommendations.map(({ ref }) => ref).join(", ") || "none"}`);
    }
  }
  if (result.plan !== null) {
    lines.push(`Plan: ${result.plan.plan_id}`);
    lines.push(
      `Changes: ${result.plan.review.changes.length} · Direct: ${result.plan.review.direct.length} · Required: ${result.plan.review.required.length}`,
    );
    for (const change of result.plan.review.changes) {
      lines.push(`  ${change.action.padEnd(7)} ${change.path}`);
    }
  }
  if (result.receipt !== null) {
    lines.push(`Receipt: ${result.receipt.result} · ${result.receipt.materialization}`);
    lines.push(`Changed paths: ${result.receipt.changed_paths.length}`);
  }
  if (result.data?.kind === "catalog-list") {
    lines.push(`Catalog components: ${result.data.components.length}`);
    for (const component of result.data.components) {
      lines.push(`  ${component.ref} ${component.version} · ${component.description}`);
    }
  } else if (result.data?.kind === "catalog-show") {
    const component = result.data.component;
    lines.push(`${component.ref} ${component.version}`);
    lines.push(`${component.kind} · ${component.trust}`);
    lines.push(component.description);
    lines.push("");
    lines.push(component.details);
    for (const relation of component.relations) {
      lines.push(`  ${relation.kind} ${relation.target} — ${relation.reason}`);
    }
  } else if (result.data?.kind === "doctor") {
    for (const check of result.data.checks) {
      lines.push(`  ${check.status.padEnd(7)} ${check.id} — ${check.message}`);
    }
  }
  for (const diagnostic of result.diagnostics) {
    lines.push(`${diagnostic.severity.toUpperCase()} ${diagnostic.code}: ${diagnostic.message}`);
    if (diagnostic.location !== null) {
      lines.push(
        `  At: ${diagnostic.location.path}${diagnostic.location.pointer === undefined ? "" : `:${diagnostic.location.pointer.replace(/^line:/u, "")}`}`,
      );
    }
    for (const evidence of diagnostic.evidence) lines.push(`  Evidence: ${evidence}`);
    if (diagnostic.action !== null) lines.push(`  Next: ${diagnostic.action}`);
  }
  return `${lines.join("\n")}\n`;
}

function taskMark(state: InteractionTask["state"]): string {
  switch (state) {
    case "done":
      return "✓";
    case "failed":
      return "×";
    case "warning":
      return "!";
    case "skipped":
      return "–";
    case "running":
      return "›";
    default:
      return "·";
  }
}
