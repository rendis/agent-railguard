import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cli, engineVersion, goRepository, localCatalogSource } from "../helpers/cli.js";

// dist/cli.js is built once for the whole run by tests/global-setup.ts.
describe("production CLI contract", () => {
  it("exposes help/version and never opens a hidden prompt without a TTY", async () => {
    expect((await cli(["--version"])).stdout.trim()).toBe(engineVersion);
    expect((await cli(["--help"])).stdout).toContain("railguard [options] [command]");
    const noCommand = await cli([]);
    expect(noCommand.code).toBe(2);
    expect(noCommand.stderr).toContain("requires a subcommand");
  });

  it("documents the complete non-interactive contract for agents", async () => {
    const rootHelp = (await cli(["--help"])).stdout;
    expect(rootHelp).toContain("--source <path>");
    expect(rootHelp).toContain("Content source precedence:");
    expect(rootHelp).toContain("Project content update:");
    expect(rootHelp).toContain("Engine update:");
    expect(rootHelp).toContain("Machine-readable operation:");
    expect(rootHelp).toContain("Exit codes:");
    expect(rootHelp).toContain("railguard issue bug|improvement");
    expect((await cli(["issue", "question"])).code).toBe(2);
    expect((await cli(["issue"])).code).toBe(2);
    expect((await cli(["scan", "--unknown"])).code).toBe(2);
    expect(rootHelp).toContain("codex | claude-code | opencode | cursor | vscode");
    expect(rootHelp).toContain("skill:NAME");
    expect(rootHelp).not.toContain("instruction-fragment:NAME");

    const initHelp = (await cli(["init", "--help"])).stdout;
    expect(initHelp).toContain("--recommended");
    expect(initHelp).toContain("--add <components...>");
    expect(initHelp).toContain("--harness <harnesses...>");
    expect(initHelp).toContain("Examples:");
    expect(initHelp).toContain("No prompt is opened");

    const syncHelp = (await cli(["sync", "--help"])).stdout;
    expect(syncHelp).toContain("project content");
    expect(syncHelp).toContain("--check");
    expect(syncHelp).toContain("--plan-only");
    expect(syncHelp).toContain("--yes");

    expect(rootHelp).toContain("railguard self-update [--check] replaces the");
    expect(rootHelp).toMatch(/^\s+self-update \[options\]\s+Replace this railguard command with the/m);
    expect(rootHelp).toContain("railguard update --check|--plan-only|--yes");
    expect(rootHelp).toMatch(/^\s+update \[options\]\s+Move this repository to the latest Railguard/m);

    const mcpHelp = (await cli(["mcp", "--help"])).stdout;
    expect(mcpHelp).toContain("never read or");
    expect(mcpHelp).toContain("persist OAuth credentials");
    expect(mcpHelp).toContain("mcp status mcp:atlassian-rovo");
    const mcpStatusHelp = (await cli(["mcp", "status", "--help"])).stdout;
    expect(mcpStatusHelp).toContain("authentication-unknown");
    const mcpLoginHelp = (await cli(["mcp", "login", "--help"])).stdout;
    expect(mcpLoginHelp).toContain("UI-owned flows remain action_required");
    const mcpLogoutHelp = (await cli(["mcp", "logout", "--help"])).stdout;
    expect(mcpLogoutHelp).toContain("does not uninstall the");
    expect(mcpLogoutHelp).toContain("MCP, edit project files");

    for (const help of [["check", "--help"], ["verify", "--help"]]) {
      const { stdout } = await cli(help);
      expect(stdout, help.join(" ")).toContain("Examples:");
      expect(stdout).toContain("change-guard");
      expect(stdout).toContain(".railguard/verify.sh");
    }
    expect((await cli(["verify", "--help"])).stdout).toContain("8 a check failed");
    const gateHelp = (await cli(["gate", "--help"])).stdout;
    expect(gateHelp).toContain("--pull-request <number>");
    expect(gateHelp).toContain("Railguard-Request");
    expect(gateHelp).toContain("pull-requests: read");
  });

  it("uses one global local source override before or after a CLI subcommand", async () => {
    const source = await localCatalogSource("9.9.9");
    try {
      for (const args of [
        ["--source", source, "catalog", "show", "skill:tdd", "--format", "json"],
        ["catalog", "show", "skill:tdd", "--source", source, "--format", "json"],
      ]) {
        const result = await cli(args);
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({
          verdict: "READY",
          data: { component: { ref: "skill:tdd", version: "9.9.9" } },
          diagnostics: [
            expect.objectContaining({ code: "catalog.source.local" }),
          ],
        });
      }
    } finally {
      await rm(source, { recursive: true, force: true });
    }
  });

  it("keeps managed instruction mappings out of the public catalog", async () => {
    const result = await cli(["catalog", "list", "--format", "json"]);
    expect(result.code).toBe(0);
    const components = JSON.parse(result.stdout).data.components as { ref: string }[];
    expect(components.some(({ ref }) => ref.startsWith("instruction-fragment:"))).toBe(false);

    const hooks = await cli(["catalog", "list", "--type", "agent-hook", "--format", "json"]);
    expect(JSON.parse(hooks.stdout).data.components.map(({ ref }: { ref: string }) => ref)).toEqual(["agent-hook:action-guard", "agent-hook:edit-feedback", "agent-hook:stop-check"]);
  });

  it("blocks catalog work instead of falling back when an explicit source is unavailable", async () => {
    const result = await cli([
      "--source", join(tmpdir(), "railguard-definitely-missing-source"),
      "catalog", "list", "--format", "json",
    ]);

    expect(result.code).toBe(5);
    expect(JSON.parse(result.stdout)).toMatchObject({
      verdict: "BLOCKED",
      diagnostics: [expect.objectContaining({ code: "catalog.source.unavailable" })],
    });
  });

  it("syncs project content from a newer source without changing the engine", async () => {
    const repository = await goRepository("content-update");
    const sourceA = await localCatalogSource("0.1.0");
    const sourceB = await localCatalogSource("0.2.0");
    try {
      const installed = await cli([
        "init",
        "--add", "skill:tdd",
        "--harness", "codex",
        "--yes",
        "--cwd", repository.root,
        "--format", "json",
        "--source", sourceA,
      ]);
      expect(installed.code).toBe(0);
      expect(JSON.parse(installed.stdout).verdict).toBe("SUCCEEDED");

      const available = await cli([
        "sync", "--check",
        "--cwd", repository.root, "--format", "json",
        "--source", sourceB,
      ]);
      expect(available.code).toBe(6);
      expect(JSON.parse(available.stdout)).toMatchObject({
        verdict: "CHANGES_AVAILABLE",
        command: "sync",
      });

      const updated = await cli([
        "sync", "--yes",
        "--cwd", repository.root, "--format", "json",
        "--source", sourceB,
      ]);
      expect(updated.code).toBe(0);
      expect(JSON.parse(updated.stdout).verdict).toBe("SUCCEEDED");

      const current = await cli([
        "sync", "--check",
        "--cwd", repository.root, "--format", "json",
        "--source", sourceB,
      ]);
      expect(current.code).toBe(0);
      expect(JSON.parse(current.stdout).verdict).toBe("NO_CHANGES");
      expect((await cli(["--version"])).stdout.trim()).toBe(engineVersion);
    } finally {
      await Promise.all([
        repository.cleanup(),
        rm(sourceA, { recursive: true, force: true }),
        rm(sourceB, { recursive: true, force: true }),
      ]);
    }
  }, 60_000);

  it("keeps JSON atomic and NDJSON ordered for a read-only scan", async () => {
    const repository = await goRepository("scan");
    try {
      const json = await cli(["scan", "--cwd", repository.root, "--format", "json"]);
      expect(json.code).toBe(0);
      expect(json.stdout.trimEnd().split("\n")).toHaveLength(1);
      expect(JSON.parse(json.stdout)).toMatchObject({
        schema: "railguard/command-result/v1",
        command: "scan",
        verdict: "READY",
        repository: { languages: ["go"], management: "uninitialized" },
      });

      const ndjson = await cli(["scan", "--cwd", repository.root, "--format", "ndjson"]);
      expect(ndjson.code).toBe(0);
      const entries = ndjson.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
      expect(entries.at(-1)).toMatchObject({ type: "result", command: "scan" });
      const events = entries.slice(0, -1);
      expect(events.length).toBeGreaterThan(0);
      expect(events.map((entry) => entry.sequence)).toEqual(
        events.map((_, index) => index + 1),
      );
    } finally {
      await repository.cleanup();
    }
  }, 30_000);

  it("supports catalog, doctor and repair queries", async () => {
    const repository = await goRepository("queries");
    try {
      const catalog = await cli(["catalog", "list", "--type", "mcp", "--format", "json"]);
      expect(JSON.parse(catalog.stdout)).toMatchObject({
        verdict: "READY",
        data: {
          kind: "catalog-list",
          components: [
            { ref: "mcp:atlassian-rovo", kind: "mcp-integration" },
            { ref: "mcp:context7", kind: "mcp-integration" },
          ],
        },
      });
      const shown = await cli([
        "catalog",
        "show",
        "mcp:context7",
        "--format",
        "json",
      ]);
      expect(JSON.parse(shown.stdout).data.component.ref).toBe("mcp:context7");

      const doctor = await cli(["doctor", "--cwd", repository.root, "--format", "json"]);
      expect(JSON.parse(doctor.stdout)).toMatchObject({
        data: { kind: "doctor" },
      });
      const repair = await cli([
        "repair",
        "--plan-only",
        "--cwd",
        repository.root,
        "--format",
        "json",
      ]);
      expect(repair.code).toBe(5);
      expect(JSON.parse(repair.stdout).verdict).toBe("BLOCKED");

    } finally {
      await repository.cleanup();
    }
  }, 45_000);

  it("configures Atlassian and exposes project-scoped native MCP authentication", async () => {
    const repository = await goRepository("atlassian-mcp");
    try {
      const installed = await cli([
        "init",
        "--add", "mcp:atlassian-rovo",
        "--harness", "claude-code",
        "--yes",
        "--cwd", repository.root,
        "--format", "json",
      ]);
      expect(installed.code).toBe(0);
      expect(JSON.parse(installed.stdout).verdict).toBe("SUCCEEDED");
      expect(await readFile(join(repository.root, ".mcp.json"), "utf8")).toContain(
        "https://mcp.atlassian.com/v1/mcp/authv2",
      );

      const status = await cli([
        "mcp", "status", "mcp:atlassian-rovo",
        "--harness", "claude-code",
        "--cwd", repository.root,
        "--format", "json",
      ]);
      expect(status.code).toBe(0);
      expect(JSON.parse(status.stdout)).toMatchObject({
        command: "mcp-status",
        verdict: "READY",
        data: {
          kind: "mcp-session",
          component: "mcp:atlassian-rovo",
          results: [{ target: "claude-code", state: "authentication-unknown" }],
        },
      });

      const login = await cli([
        "mcp", "login", "mcp:atlassian-rovo",
        "--harness", "claude-code",
        "--cwd", repository.root,
        "--format", "json",
      ]);
      expect(login.code).toBe(0);
      expect(JSON.parse(login.stdout)).toMatchObject({
        command: "mcp-login",
        verdict: "READY",
        data: {
          operation: "inspect",
          results: [{
            target: "claude-code",
            state: "authentication-unknown",
            action: { kind: "command", command: ["claude", "mcp", "list"] },
          }],
        },
      });
    } finally {
      await repository.cleanup();
    }
  }, 45_000);
});
