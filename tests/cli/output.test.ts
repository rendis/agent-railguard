import { describe, expect, it } from "vitest";
import type { CommandResultEnvelope } from "../../src/cli/command-result.js";
import {
  internalErrorResult,
  invalidInputResult,
  renderProgress,
  renderResult,
} from "../../src/cli/output.js";
import type { InteractionEvent } from "../../src/interaction/model.js";
import { componentRef, harnessTargetId } from "../../src/domain/shared/types.js";

describe("CLI output renderer", () => {
  it("renders JSON as one line", () => {
    const lines = renderResult(invalidInputResult("status", "bad input"), "json").trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ type: "result", verdict: "INVALID_INPUT", exit_code: 2 });
  });

  it("renders every human result section without hiding effects", () => {
    const output = renderResult(fullResult(), "text");
    expect(output).toContain("Repository: /tmp/project");
    expect(output).toContain("Stack: go, typescript");
    expect(output).toContain("State: managed · clean · ready");
    expect(output).toContain("Plan: sha256:");
    expect(output).toContain("create  AGENTS.md");
    expect(output).toContain("Receipt: succeeded · committed");
    expect(output).toContain("Changed paths: 1");
    expect(output).toContain("FAILED example.failure");
    expect(output).toContain("At: Makefile:113");
    expect(output).toContain('Evidence: target "check" at line 113: check: fmt test');
    expect(output).toContain("Next: Fix it");
  });

  it("renders each query data family", () => {
    const component = catalogComponent();
    const list = renderResult(resultWithData({ kind: "catalog-list", components: [component] }), "text");
    expect(list).toContain("Catalog components: 1");
    expect(list).toContain("skill:testing 0.1.0");

    const show = renderResult(resultWithData({ kind: "catalog-show", component }), "text");
    expect(show).toContain("skill · passive");
    expect(show).toContain("Detailed guidance for writing tests first");
    expect(show).toContain("requires skill:define-acceptance-criteria");

    const doctor = renderResult(resultWithData({
        kind: "doctor",
        checks: [{ id: "catalog", status: "passed", message: "Catalog is valid" }],
      }), "text");
    expect(doctor).toContain("passed  catalog");
  });

  it("renders all task states, optional progress and both error classes", () => {
    const marks = new Map([
      ["waiting", "·"],
      ["running", "›"],
      ["done", "✓"],
      ["warning", "!"],
      ["failed", "×"],
      ["skipped", "–"],
    ] as const);
    for (const [state, mark] of marks) {
      const rendered = renderProgress(taskEvent(state));
      expect(rendered).toContain(`${mark} Task ${state}`);
      expect(rendered).toContain("— detail");
    }
    expect(renderProgress(taskEvent("running", 2, 4))).toContain("2/4");
    expect(renderProgress({ type: "state", phase: "browsing" })).toBeNull();

    expect(invalidInputResult("init", "invalid")).toMatchObject({
      verdict: "INVALID_INPUT",
      exit_code: 2,
    });
    expect(internalErrorResult("sync", "boom")).toMatchObject({
      verdict: "INTERNAL_ERROR",
      exit_code: 70,
    });
  });
});

function taskEvent(
  state: "waiting" | "running" | "done" | "warning" | "failed" | "skipped",
  current?: number,
  total?: number,
): InteractionEvent {
  return Object.freeze({
    type: "task",
    task: Object.freeze({
      id: `task.${state}`,
      label: `Task ${state}`,
      detail: "detail",
      state,
      ...(current === undefined ? {} : { current }),
      ...(total === undefined ? {} : { total }),
    }),
  });
}

function resultWithData(data: CommandResultEnvelope["data"]): CommandResultEnvelope {
  return Object.freeze({ ...invalidInputResult("status", "fixture"), data });
}

function catalogComponent() {
  return Object.freeze({
    ref: componentRef("skill:testing"),
    kind: "skill" as const,
    version: "0.1.0",
    description: "Write tests first.",
    details: "Detailed guidance for writing tests first safely and effectively.",
    trust: "passive" as const,
    applies_languages: Object.freeze([]),
    relations: Object.freeze([
      Object.freeze({
        kind: "requires" as const,
        target: componentRef("skill:define-acceptance-criteria"),
        reason: "Tests need written criteria.",
      }),
    ]),
  });
}

function fullResult(): CommandResultEnvelope {
  const digest = `sha256:${"a".repeat(64)}`;
  const base = invalidInputResult("init", "fixture");
  return Object.freeze({
    ...base,
    verdict: "SUCCEEDED",
    exit_code: 0,
    repository: Object.freeze({
      root: "/tmp/project",
      fingerprint: digest,
      languages: Object.freeze(["go", "typescript"]),
      management: "managed",
      integrity: "clean",
      readiness: "ready",
      updates: "none",
      installed_direct_selections: Object.freeze([componentRef("skill:testing")]),
      installed_components: Object.freeze([componentRef("skill:testing")]),
      installed_targets: Object.freeze([harnessTargetId("codex")]),
      harnesses: Object.freeze([]),
    }),
    plan: Object.freeze({
      plan_id: digest,
      review: Object.freeze({
        changes: Object.freeze([
          Object.freeze({ action: "create", path: "AGENTS.md", owner: "project.instructions" }),
        ]),
        direct: Object.freeze([Object.freeze({ ref: "skill:testing" })]),
        required: Object.freeze([Object.freeze({ ref: "skill:define-acceptance-criteria" })]),
      }),
    }) as CommandResultEnvelope["plan"],
    receipt: Object.freeze({
      operation_id: base.operation_id,
      plan_id: digest,
      result: "succeeded",
      materialization: "committed",
      certification: "verified",
      changed_paths: Object.freeze(["AGENTS.md"]),
      diagnostics: Object.freeze([]),
    }),
    diagnostics: Object.freeze([
      Object.freeze({
        code: "example.failure",
        severity: "failed",
        location: Object.freeze({ path: "Makefile", pointer: "line:113" }),
        message: "Example failed",
        evidence: Object.freeze(['target "check" at line 113: check: fmt test']),
        impact: "Visible impact",
        action: "Fix it",
      }),
    ]),
  });
}
