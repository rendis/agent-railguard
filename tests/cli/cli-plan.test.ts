import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cli, goRepository } from "../helpers/cli.js";

// dist/cli.js is built once for the whole run by tests/global-setup.ts.
describe("production CLI contract: plans", () => {
  it("runs plan export, fresh apply, status, idempotent sync and exact remove", async () => {
    const repository = await goRepository("lifecycle");
    const outputDirectory = await mkdtemp(join(tmpdir(), "railguard-cli-plan-"));
    const planPath = join(outputDirectory, "plan.json");
    try {
      const planned = await cli([
        "plan",
        "--add",
        "pack:testing-foundation",
        "--harness",
        "codex",
        "--out",
        planPath,
        "--cwd",
        repository.root,
        "--format",
        "json",
      ]);
      expect(planned.code).toBe(0);
      const plan = JSON.parse(await readFile(planPath, "utf8"));
      expect(plan).toMatchObject({ schema: "railguard/plan/v1", mode: "reconcile" });
      expect((await stat(planPath)).mode & 0o777).toBe(0o600);

      const applied = await cli([
        "apply",
        "--plan",
        planPath,
        "--yes",
        "--cwd",
        repository.root,
        "--format",
        "json",
      ]);
      expect(applied.code).toBe(0);
      expect(JSON.parse(applied.stdout)).toMatchObject({
        command: "apply",
        verdict: "SUCCEEDED",
        plan: { plan_id: plan.plan_id },
        receipt: { plan_id: plan.plan_id, materialization: "committed" },
      });

      const status = await cli(["status", "--cwd", repository.root, "--format", "json"]);
      expect(JSON.parse(status.stdout)).toMatchObject({
        verdict: "READY",
        repository: { management: "managed", integrity: "clean" },
      });
      const sync = await cli([
        "sync",
        "--check",
        "--cwd",
        repository.root,
        "--format",
        "json",
      ]);
      expect(JSON.parse(sync.stdout).verdict).toBe("NO_CHANGES");

      const removed = await cli([
        "remove",
        "--all",
        "--yes",
        "--cwd",
        repository.root,
        "--format",
        "json",
      ]);
      expect(removed.code).toBe(0);
      expect(JSON.parse(removed.stdout)).toMatchObject({
        verdict: "SUCCEEDED",
        plan: { mode: "remove", desired_after: null },
      });
      await expect(readFile(join(repository.root, "AGENTS.md"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await Promise.all([
        repository.cleanup(),
        rm(outputDirectory, { recursive: true, force: true }),
      ]);
    }
  }, 60_000);

  it("validates typed --set input and rejects ambiguous mutation flags", async () => {
    const repository = await goRepository("typed-input");
    try {
      const invalid = await cli([
        "init",
        "--add",
        "verification-profile:go-quality",
        "--harness",
        "codex",
        "--yes",
        "--plan-only",
        "--cwd",
        repository.root,
        "--format",
        "json",
      ]);
      expect(invalid.code).toBe(2);
      expect(JSON.parse(invalid.stdout)).toMatchObject({ verdict: "INVALID_INPUT" });

      const installed = await cli([
        "init",
        "--add",
        "verification-profile:go-quality",
        "--set",
        'verification-profile:go-quality.test_packages=["./cmd/...","./internal/..."]',
        "--harness",
        "codex",
        "--yes",
        "--cwd",
        repository.root,
        "--format",
        "json",
      ]);
      expect(installed.code).toBe(0);
      expect(await readFile(join(repository.root, ".railguard/project.yaml"), "utf8")).toContain(
        "./cmd/...",
      );

      const already = await cli([
        "init",
        "--recommended",
        "--harness",
        "codex",
        "--plan-only",
        "--cwd",
        repository.root,
        "--format",
        "json",
      ]);
      expect(JSON.parse(already.stdout).verdict).toBe("ALREADY_INITIALIZED");
    } finally {
      await repository.cleanup();
    }
  }, 45_000);

  it("exits 2 on invalid input for commands that write their own report", async () => {
    const repository = await goRepository("direct-input");
    try {
      for (const args of [
        ["verify", "--format", "ndjson"],
        ["check", "--changed", "--base", ""],
        ["hook", "stop", "--harness", "vscode"],
      ]) {
        const result = await cli([...args, "--cwd", repository.root]);
        expect(result.code, `${args.join(" ")}: ${result.stderr}`).toBe(2);
        expect(result.stderr).toContain("--help");
      }
    } finally {
      await repository.cleanup();
    }
  }, 30_000);

  it("selects a component directly when an input is set on one that only a pack includes", async () => {
    const repository = await goRepository("set-through-pack");
    try {
      const init = await cli([
        "init", "--add", "pack:go-service-foundation", "--harness", "codex", "--yes",
        "--set", "verification-profile:change-guard.max_changed_lines=[\"800\"]", "--cwd", repository.root,
      ]);
      expect(init.code, init.stdout + init.stderr).toBe(0);

      const project = await readFile(join(repository.root, ".railguard/project.yaml"), "utf8");
      expect(project).toContain("- ref: pack:go-service-foundation");
      expect(project).toMatch(/- ref: verification-profile:change-guard\n\s+inputs:\n\s+max_changed_lines:\n\s+- "800"/u);

      const unknown = await cli(["plan", "--set", "verification-profile:nope.max_changed_lines=[\"1\"]", "--cwd", repository.root]);
      expect(unknown.code).toBe(5);
      expect(unknown.stdout).toContain("resolution.selection.unknown");
    } finally {
      await repository.cleanup();
    }
  }, 60_000);

  it("explains why no plan file was written instead of refusing the export", async () => {
    const repository = await goRepository("blocked-plan-out");
    const out = await mkdtemp(join(tmpdir(), "railguard-plan-out-"));
    try {
      const result = await cli(["plan", "--add", "skill:nope", "--out", join(out, "plan.json"), "--cwd", repository.root]);

      expect(result.code).toBe(5);
      expect(result.stdout).toContain("resolution.selection.unknown: A direct selection is absent from the catalog snapshot.");
      expect(result.stdout).toContain("Next: Choose a component present in the current catalog.");
      expect(result.stderr).toContain("No plan file was written");
      expect(await stat(join(out, "plan.json")).catch(() => null)).toBeNull();
    } finally {
      await rm(out, { recursive: true, force: true });
      await repository.cleanup();
    }
  });

  it("rejects a stale exported plan without mutating", async () => {
    const repository = await goRepository("stale");
    const outputDirectory = await mkdtemp(join(tmpdir(), "railguard-cli-stale-"));
    const planPath = join(outputDirectory, "plan.json");
    try {
      const planned = await cli([
        "plan",
        "--add",
        "skill:tdd",
        "--harness",
        "codex",
        "--out",
        planPath,
        "--cwd",
        repository.root,
        "--format",
        "json",
      ]);
      expect(planned.code).toBe(0);
      await writeFile(join(repository.root, "README.md"), "changed after review\n", "utf8");

      const applied = await cli([
        "apply",
        "--plan",
        planPath,
        "--yes",
        "--cwd",
        repository.root,
        "--format",
        "json",
      ]);
      expect(applied.code).toBe(5);
      expect(JSON.parse(applied.stdout)).toMatchObject({
        verdict: "BLOCKED",
        diagnostics: [
          expect.objectContaining({ code: "plan-import.repository-fingerprint-changed" }),
        ],
      });
      await expect(readFile(join(repository.root, ".railguard/project.yaml"), "utf8"))
        .rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await Promise.all([
        repository.cleanup(),
        rm(outputDirectory, { recursive: true, force: true }),
      ]);
    }
  }, 45_000);

  it("rejects a plan output inside the target repository before writing it", async () => {
    const repository = await goRepository("inside-plan-output");
    const planPath = join(repository.root, "plan.json");
    try {
      const planned = await cli([
        "plan",
        "--add",
        "skill:tdd",
        "--harness",
        "codex",
        "--out",
        planPath,
        "--cwd",
        repository.root,
        "--format",
        "json",
      ]);
      expect(planned.code).toBe(2);
      expect(JSON.parse(planned.stdout)).toMatchObject({
        verdict: "INVALID_INPUT",
        diagnostics: [
          expect.objectContaining({
            message: expect.stringContaining("outside the target repository"),
          }),
        ],
      });
      await expect(readFile(planPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await repository.cleanup();
    }
  }, 30_000);
});
