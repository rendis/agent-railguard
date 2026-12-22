import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { ExecutableProbe } from "../../src/domain/harness/model.js";
import {
  componentRef,
  harnessTargetId,
} from "../../src/domain/shared/types.js";
import { runProductCommand } from "../../src/cli/command-runner.js";
import { exitCodeForVerdict } from "../../src/cli/exit-codes.js";
import { renderResult } from "../../src/cli/output.js";
import type { InteractionEvent } from "../../src/interaction/model.js";
import { createInteractionRuntime } from "../../src/interaction/interaction-session.js";
import { createTempRepository } from "../helpers/temp-repository.js";

const probe: ExecutableProbe = {
  async probe() {
    return {
      detected: true,
      path: "/test/bin/codex",
      version: "codex interaction contract",
      diagnostics: [],
    };
  },
};

const codex = harnessTargetId("codex");
const goHexagonal = componentRef("skill:develop-go-hexagonal-service");
const execute = promisify(execFile);

describe("production shared CLI/TUI interaction contract", () => {
  it("preserves preflight diagnostics when planning stops before creating a plan", async () => {
    const repository = await createTempRepository({});
    const interaction = await runtime("44444444-4444-4444-8444-444444444444");
    try {
      const result = await runProductCommand(interaction, {
        command: "init",
        root: repository.root,
        recommended: false,
        add: [componentRef("pack:testing-foundation")],
        targets: [codex],
        setInputs: [],
        approve: false,
      });
      expect(result.verdict).toBe("BLOCKED");
      expect(result.diagnostics).toContainEqual(expect.objectContaining({
        code: "repository.gate.git-uninitialized",
        severity: "blocked",
      }));
      expect(interaction.session.snapshot.diagnostics).toContainEqual(expect.objectContaining({
        code: "repository.gate.git-uninitialized",
      }));
    } finally {
      await Promise.all([interaction.dispose(), repository.cleanup()]);
    }
  });

  it("runs install and direct-selection removal through one resolver and mutation pipeline", async () => {
    const repository = await goRepository();
    const interaction = await runtime("33333333-3333-4333-8333-333333333333");
    try {
      const baseline = await interaction.applicationRuntime.application.scan(repository.root);
      expect(baseline.kind).toBe("ready");
      const install = await runProductCommand(interaction, {
        command: "init",
        root: repository.root,
        recommended: false,
        add: [goHexagonal, componentRef("verification-profile:go-quality")],
        targets: [codex],
        setInputs: [],
        approve: true,
      });
      expect(install.verdict).toBe("SUCCEEDED");
      expect(install.receipt?.materialization).toBe("committed");
      expect(install.components.map(({ ref }) => ref).sort()).toEqual([
        "git-gate:pre-commit-check",
        "git-gate:pre-push-verify",
        "skill:build-e2e-test-suite",
        "skill:configure-go-quality",
        "skill:develop-go-hexagonal-service",
        "skill:develop-hexagonal-service",
        "skill:review-go-quality",
        "skill:test-go-service",
        "skill:testing",
        "verification-profile:go-quality",
      ]);

      const removal = await runProductCommand(interaction, {
        command: "remove",
        root: repository.root,
        all: true,
        components: [],
        approve: true,
      });
      expect(removal.verdict).toBe("SUCCEEDED");
      expect(removal.direct_selections).toEqual([]);
      expect(removal.components).toEqual([]);
      expect(removal.plan?.mode).toBe("remove");
      expect(removal.plan?.review.changes.every((change) => change.action === "remove")).toBe(true);

      const restored = await interaction.applicationRuntime.application.scan(repository.root);
      expect(restored.kind).toBe("ready");
      if (baseline.kind === "ready" && restored.kind === "ready") {
        expect(restored.snapshot.fingerprint).toBe(baseline.snapshot.fingerprint);
      }
    } finally {
      await Promise.all([interaction.dispose(), repository.cleanup()]);
    }
  });

  it("cancels a reviewed plan without mutating the repository", async () => {
    const repository = await goRepository();
    const interaction = await runtime("44444444-4444-4444-8444-444444444444");
    try {
      const baseline = await interaction.applicationRuntime.application.scan(repository.root);
      const planned = await runProductCommand(interaction, {
        command: "init",
        root: repository.root,
        recommended: false,
        add: [goHexagonal],
        targets: [codex],
        setInputs: [],
        approve: false,
      });
      expect(planned.verdict).toBe("PLAN_READY");

      await interaction.session.dispatch({ type: "cancel-operation" });
      expect(interaction.session.snapshot.receipt).toMatchObject({
        planId: planned.plan?.plan_id,
        result: "cancelled",
        materialization: "unchanged",
      });

      const after = await interaction.applicationRuntime.application.scan(repository.root);
      if (baseline.kind === "ready" && after.kind === "ready") {
        expect(after.snapshot.fingerprint).toBe(baseline.snapshot.fingerprint);
      }
    } finally {
      await Promise.all([interaction.dispose(), repository.cleanup()]);
    }
  });

  it("honors cancellation at the apply pre-mutation boundary", async () => {
    const repository = await goRepository();
    const interaction = await runtime("77777777-7777-4777-8777-777777777777");
    try {
      const baseline = await interaction.applicationRuntime.application.scan(repository.root);
      if (baseline.kind !== "ready") throw new Error("Expected ready baseline");
      await interaction.session.dispatch({ type: "scan", root: repository.root });
      await interaction.session.dispatch({
        type: "replace-draft",
        selections: [{ ref: goHexagonal }],
        targets: [codex],
      });
      const reviewed = await interaction.session.dispatch({
        type: "request-plan",
        mode: "reconcile",
      });
      if (reviewed.plan?.id === null || reviewed.plan?.id === undefined) {
        throw new Error("Expected reviewable plan");
      }
      let cancellation: Promise<unknown> | null = null;
      let cancellationRequested = false;
      const unsubscribe = interaction.session.subscribe(({ snapshot }) => {
        if (snapshot.phase === "applying" && !cancellationRequested) {
          cancellationRequested = true;
          cancellation = interaction.session.dispatch({ type: "cancel-operation" });
        }
      });
      const finished = await interaction.session.dispatch({
        type: "approve-plan",
        planId: reviewed.plan.id,
      });
      unsubscribe();
      await cancellation;

      expect(["cancelled", "rolled-back"]).toContain(finished.receipt?.result);
      const after = await interaction.applicationRuntime.application.scan(repository.root);
      expect(after.snapshot.fingerprint).toBe(baseline.snapshot.fingerprint);
    } finally {
      await Promise.all([interaction.dispose(), repository.cleanup()]);
    }
  });

  it("rolls back when cancellation arrives after a journaled unit starts", async () => {
    const repository = await goRepository();
    const interaction = await runtime("88888888-8888-4888-8888-888888888888");
    try {
      const baseline = await interaction.applicationRuntime.application.scan(repository.root);
      if (baseline.kind !== "ready") throw new Error("Expected ready baseline");
      await interaction.session.dispatch({ type: "scan", root: repository.root });
      await interaction.session.dispatch({
        type: "replace-draft",
        selections: [{ ref: goHexagonal }],
        targets: [codex],
      });
      const reviewed = await interaction.session.dispatch({ type: "request-plan", mode: "reconcile" });
      if (reviewed.plan?.id === null || reviewed.plan?.id === undefined) {
        throw new Error("Expected reviewable plan");
      }
      let cancellationRequested = false;
      let cancellation: Promise<unknown> | null = null;
      const unsubscribe = interaction.session.subscribe(({ event }) => {
        if (
          event.type === "task" &&
          event.task.id.startsWith("apply.apply.") &&
          event.task.state === "running" &&
          !cancellationRequested
        ) {
          cancellationRequested = true;
          cancellation = interaction.session.dispatch({ type: "cancel-operation" });
        }
      });
      const finished = await interaction.session.dispatch({
        type: "approve-plan",
        planId: reviewed.plan.id,
      });
      unsubscribe();
      await cancellation;

      expect(
        finished.receipt?.result,
        JSON.stringify(finished.receipt?.diagnostics),
      ).toBe("rolled-back");
      const after = await interaction.applicationRuntime.application.scan(repository.root);
      expect(after.snapshot.fingerprint).toBe(baseline.snapshot.fingerprint);
    } finally {
      await Promise.all([interaction.dispose(), repository.cleanup()]);
    }
  });

  it("keeps JSON atomic, task states ordered and exit meanings explicit", async () => {
    const repository = await goRepository();
    const interaction = await runtime("55555555-5555-4555-8555-555555555555");
    try {
      const events: InteractionEvent[] = [];
      interaction.session.subscribe(({ event }) => events.push(event));
      const run = await runProductCommand(interaction, {
        command: "init",
        root: repository.root,
        recommended: false,
        add: [goHexagonal],
        targets: [codex],
        setInputs: [],
        approve: false,
      });
      const jsonLines = renderResult(run, "json").trimEnd().split("\n");
      expect(jsonLines).toHaveLength(1);
      expect(JSON.parse(jsonLines[0]!)).toEqual(run);

      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "task",
            task: expect.objectContaining({ id: "scan.catalog", state: "running" }),
          }),
          expect.objectContaining({
            type: "task",
            task: expect.objectContaining({ id: "scan.catalog", state: "done" }),
          }),
          expect.objectContaining({
            type: "task",
            task: expect.objectContaining({ id: "scan.harness.codex", state: "done" }),
          }),
        ]),
      );
      const terminalTasks = new Set<string>();
      for (const event of events) {
        if (event.type !== "task") {
          continue;
        }
        expect(
          terminalTasks.has(event.task.id) && event.task.state === "running",
          `${event.task.id} regressed from a terminal state to running`,
        ).toBe(false);
        if (["done", "warning", "failed", "skipped"].includes(event.task.state)) {
          terminalTasks.add(event.task.id);
        }
      }

      expect({
        ready: exitCodeForVerdict("READY"),
        invalid: exitCodeForVerdict("INVALID_INPUT"),
        scope: exitCodeForVerdict("INVALID_SCOPE"),
        readiness: exitCodeForVerdict("READINESS_BLOCKED"),
        conflict: exitCodeForVerdict("BLOCKED"),
        changes: exitCodeForVerdict("CHANGES_AVAILABLE"),
        apply: exitCodeForVerdict("FAILED"),
        verification: exitCodeForVerdict("VERIFICATION_FAILED"),
        cancelled: exitCodeForVerdict("CANCELLED"),
        internal: exitCodeForVerdict("UNKNOWN"),
      }).toEqual({
        ready: 0,
        invalid: 2,
        scope: 3,
        readiness: 4,
        conflict: 5,
        changes: 6,
        apply: 7,
        verification: 8,
        cancelled: 130,
        internal: 70,
      });
    } finally {
      await Promise.all([interaction.dispose(), repository.cleanup()]);
    }
  });

  it("rejects approval of any plan ID other than the reviewed plan", async () => {
    const repository = await goRepository();
    const interaction = await runtime("66666666-6666-4666-8666-666666666666");
    try {
      const baseline = await interaction.applicationRuntime.application.scan(repository.root);
      await runProductCommand(interaction, {
        command: "init",
        root: repository.root,
        recommended: false,
        add: [goHexagonal],
        targets: [codex],
        setInputs: [],
        approve: false,
      });
      await interaction.session.dispatch({
        type: "approve-plan",
        planId: `sha256:${"0".repeat(64)}`,
      });
      expect(interaction.session.snapshot.receipt).toMatchObject({
        result: "rejected",
        materialization: "unchanged",
      });
      expect(interaction.session.snapshot.diagnostics.map((entry) => entry.code)).toContain(
        "interaction.approval.plan-id-mismatch",
      );
      const after = await interaction.applicationRuntime.application.scan(repository.root);
      if (baseline.kind === "ready" && after.kind === "ready") {
        expect(after.snapshot.fingerprint).toBe(baseline.snapshot.fingerprint);
      }
    } finally {
      await Promise.all([interaction.dispose(), repository.cleanup()]);
    }
  });
});

async function runtime(operationId: string) {
  return await createInteractionRuntime({
    operationId,
    executableProbe: probe,
    catalogFile: resolve("railguard.yaml"),
  });
}

async function goRepository() {
  const repository = await createTempRepository({
    "go.mod": "module example.com/shared-surface\n\ngo 1.24\n",
    "README.md": "# Shared surface fixture\n",
  });
  await execute("git", ["init", "--quiet", repository.root]);
  return repository;
}
