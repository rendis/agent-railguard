import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { createTempRepository } from "../helpers/temp-repository.js";
import { sha256 } from "../../src/domain/shared/types.js";

const execute = promisify(execFile);
const cliPath = resolve("dist/cli.js");
const engineVersion = (JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string }).version;

beforeAll(async () => {
  await execute(process.execPath, ["esbuild.config.mjs"], { cwd: resolve(".") });
}, 30_000);

describe.sequential("production CLI contract", () => {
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

  it("lists the cached engines and removes only the requested ones with --yes", async () => {
    const cache = await mkdtemp(join(tmpdir(), "railguard-cli-versions-"));
    const environment = { XDG_CACHE_HOME: cache };
    try {
      expect(await cli(["versions"], environment)).toMatchObject({
        code: 0,
        stdout: `No Railguard engines are cached in ${join(cache, "railguard")}.\n`,
      });
      for (const version of ["0.1.2", "0.1.10"]) {
        await mkdir(join(cache, "railguard", version), { recursive: true });
        await writeFile(join(cache, "railguard", version, "railguard"), "engine");
      }
      await mkdir(join(cache, "railguard", "content"));
      await writeFile(join(cache, "railguard", "latest.json"), `${JSON.stringify({ checked_at: Date.now(), latest: "0.1.10" })}\n`);

      const listed = await cli(["versions"], environment);
      expect(listed.code, listed.stderr).toBe(0);
      expect(listed.stdout).toContain("  0.1.10      1 KB  latest\n  0.1.2       1 KB\n");
      expect(listed.stdout).not.toContain("content");

      const preview = await cli(["versions", "--remove", "0.1.2"], environment);
      expect(preview).toMatchObject({ code: 6, stdout: "Would remove 0.1.2 (1 KB). Run again with --yes to remove them.\n" });
      expect(await stat(join(cache, "railguard", "0.1.2"))).toBeTruthy();
      expect((await cli(["versions", "--remove", "0.1.3", "--yes"], environment)).code).toBe(2);
      expect((await cli(["versions", "--yes"], environment)).code).toBe(2);

      expect(await cli(["versions", "--remove", "0.1.2", "--yes"], environment)).toMatchObject({
        code: 0,
        stdout: "Removed 0.1.2 (1 KB).\n",
      });
      await expect(stat(join(cache, "railguard", "0.1.2"))).rejects.toThrow();
      expect(await stat(join(cache, "railguard", "0.1.10"))).toBeTruthy();
      expect(await stat(join(cache, "railguard", "content"))).toBeTruthy();
    } finally {
      await rm(cache, { recursive: true, force: true });
    }
  });

  it("updates a repository to another release and runs every command with its pinned engine", async () => {
    const repository = await goRepository("engine-update");
    const workspace = await mkdtemp(join(tmpdir(), "railguard-cli-update-"));
    try {
      const init = await cli(["init", "--add", "verification-profile:go-quality", "--harness", "codex", "--yes", "--cwd", repository.root]);
      expect(init.code, init.stderr).toBe(0);
      const launcher = join(repository.root, ".railguard/bin/railguard");
      const pinned = await readFile(launcher, "utf8");
      expect(pinned).toContain(`version=${engineVersion}\n`);

      const release = join(workspace, "release");
      const asset = `railguard-${process.platform}-${process.arch}`;
      // Like a real engine, sync --yes rewrites the launcher with its own version.
      const engine = [
        "#!/bin/sh",
        'if [ "$1" = --version ]; then echo 9.9.9; exit 0; fi',
        'echo "engine 9.9.9 ran $*"',
        'if [ "$1 $2" = "sync --yes" ]; then',
        '  sed "s/^version=.*/version=9.9.9/" "$4/.railguard/bin/railguard" > "$4/.railguard/bin/next" \\',
        '    && cat "$4/.railguard/bin/next" > "$4/.railguard/bin/railguard" && rm "$4/.railguard/bin/next"',
        "fi",
        "",
      ].join("\n");
      await mkdir(release);
      await writeFile(join(release, asset), engine);
      await writeFile(join(release, "SHA256SUMS"), `${sha256(engine).slice("sha256:".length)}  ${asset}\n`);
      const environment = { XDG_CACHE_HOME: join(workspace, "cache"), RAILGUARD_DOWNLOAD_URL: `file://${release}` };

      const check = await cli(["update", "--check", "--to", "9.9.9", "--cwd", repository.root], environment);
      expect(check).toMatchObject({ code: 6, stdout: `Railguard 9.9.9 is available; this repository runs ${engineVersion}.\n` });

      const plan = await cli(["update", "--plan-only", "--to", "9.9.9", "--cwd", repository.root], environment);
      expect(plan.code, plan.stderr).toBe(0);
      expect(plan.stdout).toBe([
        `engine 9.9.9 ran sync --plan-only --cwd ${repository.root} --format text`,
        "",
        `Plan only: this repository would move from Railguard ${engineVersion} to 9.9.9; nothing was applied.`,
        `Changes: https://github.com/rendis/agent-railguard/compare/v${engineVersion}...v9.9.9`,
        "",
      ].join("\n"));
      expect(await readFile(launcher, "utf8")).toBe(pinned);

      const update = await cli(["update", "--yes", "--to", "9.9.9", "--cwd", repository.root], environment);
      expect(update.code, update.stderr).toBe(0);
      expect(update.stdout).toBe([
        `engine 9.9.9 ran sync --yes --cwd ${repository.root} --format text`,
        "",
        `Railguard updated from ${engineVersion} to 9.9.9.`,
        `Changes: https://github.com/rendis/agent-railguard/compare/v${engineVersion}...v9.9.9`,
        "",
      ].join("\n"));
      expect(await readFile(launcher, "utf8")).toBe(pinned.replace(`version=${engineVersion}`, "version=9.9.9"));
      const delegated = await cli(["status", "--cwd", repository.root], environment);
      expect(delegated).toMatchObject({ code: 0, stdout: `engine 9.9.9 ran status --cwd ${repository.root}\n` });
      const subdirectory = join(repository.root, "internal");
      await mkdir(subdirectory);
      const nested = await cli(["status", "--cwd", subdirectory], environment);
      expect(nested).toMatchObject({ code: 0, stdout: `engine 9.9.9 ran status --cwd ${subdirectory}\n` });
      const unobtainable = await cli(["update", "--check", "--to", "9.9.10", "--cwd", repository.root], {
        ...environment,
        RAILGUARD_DOWNLOAD_URL: `file://${workspace}/missing`,
      });
      expect(unobtainable).toMatchObject({ code: 6, stdout: "Railguard 9.9.10 is available; this repository runs 9.9.9.\n" });
      const report = await cli(["issue", "bug", "--cwd", repository.root], environment);
      expect(report.code, report.stderr).toBe(0);
      expect(report.stdout).toContain(`- Railguard: ${engineVersion} (this repository pins 9.9.9)`);
      const draft = join(workspace, "issue.md");
      await writeFile(draft, "check --changed falla en <repo>.\n");
      expect(await cli(["issue", "--check", draft, "--cwd", repository.root], environment)).toMatchObject({ code: 0 });
      await writeFile(draft, `Falla en ${repository.root}.\n`);
      const leaked = await cli(["issue", "--check", draft, "--cwd", repository.root], environment);
      expect(leaked.code).toBe(8);
      expect(leaked.stdout).toContain(`${draft}:1:10 absolute path: ${repository.root}`);
      expect((await cli(["issue", "bug", "--check", draft])).code).toBe(2);
      expect((await cli(["issue", "--check", join(workspace, "missing.md")])).code).toBe(2);
      await writeFile(launcher, pinned);

      await mkdir(join(workspace, "cache", "railguard"), { recursive: true });
      await writeFile(join(workspace, "cache", "railguard", "latest.json"), JSON.stringify({ checked_at: Date.now(), latest: "9.9.9" }));
      const notified = await cli(["status", "--cwd", repository.root, "--format", "json"], { ...environment, RAILGUARD_NO_UPDATE_CHECK: "", CI: "" });
      expect(notified.stderr).toContain(`railguard: Railguard 9.9.9 is available; this repository runs ${engineVersion}.`);
      expect(JSON.parse(notified.stdout)).toMatchObject({ command: "status" });
      const quietInCi = await cli(["status", "--cwd", repository.root], { ...environment, RAILGUARD_NO_UPDATE_CHECK: "", CI: "true" });
      expect(quietInCi.stderr).not.toContain("is available");
    } finally {
      await Promise.all([repository.cleanup(), rm(workspace, { recursive: true, force: true })]);
    }
  }, 60_000);

  it("activates the declared Git hooks in a clone that lacks them, but keeps a developer's own", async () => {
    const repository = await goRepository("gate-activation");
    try {
      const withoutProfile = await cli(["init", "--add", "git-gate:pre-commit-check", "--harness", "codex", "--yes", "--cwd", repository.root, "--format", "json"]);
      expect(withoutProfile.code).toBe(5);
      expect(JSON.parse(withoutProfile.stdout)).toMatchObject({
        verdict: "BLOCKED",
        diagnostics: expect.arrayContaining([expect.objectContaining({ code: "resolution.git-gate.profile-missing" })]),
      });
      expect((await cli(["init", "--add", "git-gate:pre-commit-check", "verification-profile:change-guard", "--harness", "codex", "--yes", "--cwd", repository.root])).code).toBe(0);
      expect(await readFile(join(repository.root, ".railguard/hooks/pre-commit"), "utf8")).toContain("check --changed --staged");
      const hooksPath = async () => (await execute("git", ["-C", repository.root, "config", "--get", "core.hooksPath"]).catch(() => ({ stdout: "" }))).stdout.trim();
      await execute("git", ["-C", repository.root, "config", "--unset", "core.hooksPath"]);

      const activated = await cli(["status", "--cwd", repository.root]);

      expect(activated.stderr).toContain("railguard: activated this repository's Git hooks (core.hooksPath=.railguard/hooks)");
      expect(activated.stdout).toContain("State: managed · clean");
      expect(await hooksPath()).toBe(".railguard/hooks");
      await execute("git", ["-C", repository.root, "config", "core.hooksPath", ".husky"]);
      expect((await cli(["status", "--cwd", repository.root])).stderr).not.toContain("activated");
      expect(await hooksPath()).toBe(".husky");
    } finally {
      await repository.cleanup();
    }
  });

  it("lets the commit that renames a test justify it in its own message, through the real Git hooks", async () => {
    const repository = await goRepository("same-commit-justify");
    const tools = await mkdtemp(join(tmpdir(), "railguard-shim-"));
    try {
      // The launcher runs a `railguard` on PATH of exactly the pinned version: this build.
      await mkdir(join(tools, "bin"));
      await writeFile(join(tools, "bin", "railguard"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cliPath)} "$@"\n`, { mode: 0o755 });
      const environment = {
        ...process.env,
        PATH: `${join(tools, "bin")}:${process.env.PATH ?? ""}`,
        XDG_CACHE_HOME: join(tools, "cache"),
        NO_COLOR: "1",
        RAILGUARD_NO_UPDATE_CHECK: "1",
      };
      const git = async (...args: string[]) => {
        try {
          const result = await execute("git", ["-C", repository.root, "-c", "user.email=a@b", "-c", "user.name=t", ...args], { env: environment });
          return { code: 0, output: result.stdout + result.stderr };
        } catch (error) {
          const failure = error as { code?: number; stdout?: string; stderr?: string };
          return { code: failure.code ?? 70, output: (failure.stdout ?? "") + (failure.stderr ?? "") };
        }
      };
      const file = "a_test.go";
      await writeFile(join(repository.root, file), "package a\n\nimport \"testing\"\n\nfunc TestOld(t *testing.T) {}\n");
      const init = await cli(["init", "--add", "verification-profile:change-guard", "git-gate:pre-commit-check", "--harness", "codex", "--yes", "--cwd", repository.root]);
      expect(init.code, init.stdout + init.stderr).toBe(0);
      await git("add", ".");
      expect((await git("commit", "-qm", "configure railguard", "--no-verify")).code).toBe(0);
      await git("branch", "-M", "main");
      await git("checkout", "-qb", "feature");
      await writeFile(join(repository.root, file), "package a\n\nimport \"testing\"\n\nfunc TestNew(t *testing.T) {}\n");
      await git("add", file);

      const unjustified = await git("commit", "-qm", "test: rename the test");
      expect(unjustified.code, unjustified.output).not.toBe(0);
      expect(unjustified.output).toContain("a_test.go: test TestOld renamed to TestNew (test-renamed: needs a justification)");
      expect(unjustified.output).toContain('git commit -m "<your message>" -m "Railguard-Justify: test-renamed <path>: <why this is right>"');

      // Only a justification counts from the message being written; an acceptance never does.
      const accepted = await git("commit", "-qm", "test: rename the test", "-m", "Railguard-Allow: change-integrity: renamed");
      expect(accepted.code, accepted.output).not.toBe(0);
      expect(accepted.output).toContain("(test-renamed: needs a justification)");

      const justified = await git("commit", "-qm", "test: rename the test", "-m", "Railguard-Justify: test-renamed a_test.go: the name follows the new term");
      expect(justified.code, justified.output).toBe(0);
      expect((await git("log", "-1", "--format=%B")).output).toContain("Railguard-Justify: test-renamed a_test.go: the name follows the new term");
      expect((await git("rev-list", "--count", "main..HEAD")).output.trim()).toBe("1");

      // The push gate and CI read the trailer from the commit that carries the change.
      const branch = await cli(["check", "--changed", "--base", "main", "--cwd", repository.root]);
      expect(branch.code, branch.stdout).toBe(0);
      expect(branch.stdout).toContain("(justified: the name follows the new term)");
    } finally {
      await rm(tools, { recursive: true, force: true });
      await repository.cleanup();
    }
  }, 90_000);

  it("judges only the staged change with --staged, leaving untracked work for its own commit", async () => {
    const repository = await goRepository("staged-check");
    try {
      expect((await cli(["init", "--add", "verification-profile:change-guard", "--harness", "codex", "--yes", "--cwd", repository.root])).code).toBe(0);
      const git = (...args: string[]) => execute("git", ["-C", repository.root, "-c", "user.email=a@b", "-c", "user.name=t", ...args]);
      await git("add", ".");
      await git("commit", "-qm", "configure railguard", "--no-verify");
      await git("branch", "-M", "main");
      await git("checkout", "-qb", "feature");
      await writeFile(join(repository.root, "notes.md"), "staged\n");
      await git("add", "notes.md");
      await mkdir(join(repository.root, "tool"));
      await writeFile(join(repository.root, "tool", "client.py"), "def request():  # pragma: no cover\n    pass\n");

      const whole = await cli(["check", "--changed", "--base", "main", "--cwd", repository.root]);
      expect(whole.code).toBe(8);
      expect(whole.stdout).toContain("tool/client.py:1: coverage exclusion");
      const staged = await cli(["check", "--changed", "--staged", "--base", "main", "--cwd", repository.root]);
      expect(staged.code, staged.stdout).toBe(0);
      expect(staged.stdout).toContain("Railguard check · staged changes since main");
      expect((await cli(["check", "--staged", "--cwd", repository.root])).code).toBe(2);
    } finally {
      await repository.cleanup();
    }
  }, 60_000);

  it("leaves a profile out of the pre-push hook by its git_hooks input, while verify --changed still runs it", async () => {
    const repository = await goRepository("hook-profiles");
    const bin = await mkdtemp(join(tmpdir(), "railguard-go-"));
    try {
      const init = await cli([
        "init", "--add", "verification-profile:go-mutation", "--add", "git-gate:pre-push-verify", "--harness", "codex", "--yes",
        "--set", "verification-profile:go-mutation.git_hooks=[\"pre-commit\"]", "--cwd", repository.root,
      ]);
      expect(init.code, init.stdout + init.stderr).toBe(0);
      expect(await readFile(join(repository.root, ".railguard/hooks/pre-push"), "utf8"))
        .toContain(".railguard/bin/railguard verify --changed --git-hook pre-push || status=$?");
      const git = (...args: string[]) => execute("git", ["-C", repository.root, "-c", "user.email=a@b", "-c", "user.name=t", ...args]);
      await git("add", ".");
      await git("commit", "-qm", "configure railguard", "--no-verify");
      await git("branch", "-M", "main");
      await git("checkout", "-qb", "feature");
      await mkdir(join(repository.root, "calc"));
      await writeFile(join(repository.root, "calc", "calc.go"), "package calc\n\n// Neg negates a value.\nfunc Neg(a int) int { return -a }\n");
      // Gremlins stands in for the pinned tool: it records each run and finds no mutant.
      const runs = join(bin, "unleash.log");
      const realGo = (await execute("sh", ["-c", "command -v go"])).stdout.trim();
      await writeFile(join(bin, "go"), [
        "#!/bin/sh",
        'case "$*" in',
        "  \"tool -modfile=go.mod -n gremlins\") exit 0 ;;",
        `  *" unleash "*) echo run >> ${JSON.stringify(runs)}; exit 0 ;;`,
        "esac",
        `exec ${JSON.stringify(realGo)} "$@"`,
        "",
      ].join("\n"), { mode: 0o755 });
      const environment = { PATH: `${bin}:${process.env.PATH ?? ""}` };

      const prePush = await cli(["verify", "--changed", "--git-hook", "pre-push", "--base", "main", "--cwd", repository.root], environment);
      expect(prePush.code, prePush.stdout + prePush.stderr).toBe(0);
      expect(prePush.stdout).toContain("Not run in the pre-push hook (git_hooks); railguard verify --changed runs it");
      expect(await stat(runs).catch(() => null)).toBeNull();

      const merge = await cli(["verify", "--changed", "--base", "main", "--cwd", repository.root], environment);
      expect(merge.code, merge.stdout + merge.stderr).toBe(0);
      expect(merge.stdout).toContain("0 mutant(s) killed on changed lines");
      expect((await readFile(runs, "utf8")).trim().split("\n")).toHaveLength(1);

      const preCommit = await cli(["verify", "--changed", "--git-hook", "pre-commit", "--base", "main", "--cwd", repository.root], environment);
      expect(preCommit.code, preCommit.stdout + preCommit.stderr).toBe(0);
      expect((await readFile(runs, "utf8")).trim().split("\n")).toHaveLength(2);

      expect((await cli(["verify", "--git-hook", "pre-push", "--cwd", repository.root])).code).toBe(2);
      expect((await cli(["verify", "--changed", "--git-hook", "post-merge", "--cwd", repository.root])).code).toBe(2);
    } finally {
      await rm(bin, { recursive: true, force: true });
      await repository.cleanup();
    }
  }, 90_000);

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

  it("gates a pull request: a requested finding passes only with a configured approver's approval of the head", async () => {
    const repository = await goRepository("pull-request-gate");
    const bin = await mkdtemp(join(tmpdir(), "railguard-gh-"));
    try {
      const git = (...args: string[]) => execute("git", ["-C", repository.root, "-c", "user.email=a@b", "-c", "user.name=t", ...args]);
      await writeFile(join(repository.root, "a_test.go"), "package a\n\nimport \"testing\"\n\nfunc TestA(t *testing.T) {}\n");
      const init = await cli([
        "init", "--add", "verification-profile:change-guard", "--harness", "codex", "--yes",
        "--set", "verification-profile:change-guard.approvers=[\"owner\"]", "--cwd", repository.root,
      ]);
      expect(init.code, init.stdout + init.stderr).toBe(0);
      await git("add", ".");
      await git("commit", "-qm", "configure railguard", "--no-verify");
      await git("branch", "-M", "main");
      await git("checkout", "-qb", "feature");
      await git("commit", "-q", "--allow-empty", "--no-verify", "-m", "chore: request acceptance", "-m", "Railguard-Request: change-integrity: another suite covers it");
      await git("rm", "-q", "a_test.go");
      await git("commit", "-qm", "test: drop the unit test", "--no-verify");
      const head = (await git("rev-parse", "HEAD")).stdout.trim();

      const reviews = join(bin, "reviews.json");
      await writeFile(reviews, "[]\n");
      await writeFile(join(bin, "gh"), [
        "#!/bin/sh",
        'case "$2" in',
        `  */reviews*) cat ${JSON.stringify(reviews)} ;;`,
        `  *) echo '{"head":{"sha":"${head}"},"user":{"login":"agent[bot]","type":"Bot"}}' ;;`,
        "esac",
        "",
      ].join("\n"), { mode: 0o755 });
      const environment = { PATH: `${bin}:${process.env.PATH ?? ""}`, GITHUB_TOKEN: "", GH_TOKEN: "", GITHUB_REPOSITORY: "owner/repo" };
      const gate = (...extra: string[]) => cli(["gate", "--pull-request", "5", "--base", "main", "--cwd", repository.root, ...extra], environment);

      const local = await cli(["verify", "--changed", "--base", "main", "--cwd", repository.root]);
      expect(local.code, local.stdout).toBe(0);
      expect(local.stdout).toContain("Result: PENDING");

      const waiting = await gate();
      expect(waiting.code, waiting.stdout).toBe(8);
      expect(waiting.stdout).toContain("awaiting approval");
      expect(waiting.stdout).toContain("@owner");

      await writeFile(reviews, JSON.stringify([{ user: { login: "owner", type: "User" }, state: "APPROVED", commit_id: "0".repeat(40) }]));
      const stale = await gate("--format", "json");
      expect(stale.code).toBe(8);
      expect(JSON.parse(stale.stdout).pull_request.notes[0]).toContain("approve again");

      await writeFile(reviews, JSON.stringify([{ user: { login: "owner", type: "User" }, state: "APPROVED", commit_id: head }]));
      const approved = await gate();
      expect(approved.code, approved.stdout).toBe(0);
      expect(approved.stdout).toContain("approved by owner");

      await git("checkout", "-q", "main");
      const wrongCheckout = await gate();
      expect(wrongCheckout.code).toBe(5);
      expect(wrongCheckout.stdout).toContain("verification.pull-request.head-mismatch");
      expect((await cli(["gate", "--cwd", repository.root])).code).toBe(2);
      expect((await cli(["gate", "--pull-request", "abc", "--cwd", repository.root])).code).toBe(2);
    } finally {
      await rm(bin, { recursive: true, force: true });
      await repository.cleanup();
    }
  }, 90_000);

  it("rejects an update outside a configured repository or to a malformed version", async () => {
    const repository = await goRepository("update-input");
    try {
      const unconfigured = await cli(["update", "--yes", "--to", "1.0.0", "--cwd", repository.root]);
      expect(unconfigured.code).toBe(2);
      // Its own next step replaces the generic advice to correct the input, which is not wrong.
      expect(unconfigured.stderr).toBe(
        `This directory is not configured by Railguard: ${repository.root} has no .railguard/project.yaml.\n` +
        "Run railguard update from the root of a repository that uses Railguard. To update the railguard command itself, run: railguard self-update\n",
      );
      const malformed = await cli(["update", "--yes", "--to", "latest", "--cwd", repository.root]);
      expect(malformed.stderr).toContain("correct the input");
      expect((await cli(["update", "--yes", "--to", "latest", "--cwd", repository.root])).code).toBe(2);
      expect((await cli(["update", "--cwd", repository.root])).code).toBe(2);
    } finally {
      await repository.cleanup();
    }
  });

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

async function cli(
  args: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv> = {},
) {
  try {
    const result = await execute(process.execPath, [cliPath, ...args], {
      cwd: resolve("."),
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: "1", RAILGUARD_NO_UPDATE_CHECK: "1", ...environment },
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === "number" ? failure.code : 70,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
}

async function goRepository(name: string) {
  const repository = await createTempRepository({
    "go.mod": `module example.com/${name}\n\ngo 1.24\n`,
    "README.md": `# ${name}\n`,
  });
  await execute("git", ["init", "--quiet", repository.root]);
  return repository;
}

async function localCatalogSource(version: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "railguard-cli-source-"));
  await mkdir(join(root, "skills"), { recursive: true });
  await cp(resolve("skills/tdd"), join(root, "skills/tdd"), { recursive: true });
  await writeFile(join(root, "railguard.yaml"), [
    "schema: railguard/v1",
    `version: ${version}`,
    "catalog:",
    "  skills:",
    "    tdd:",
    `      version: ${version}`,
    "      details: Apply a complete test-driven development workflow with explicit red, green and refactor evidence.",
    "      source: skills/tdd",
    "  mcps: {}",
    "  verification-profiles: {}",
    "  git-gates: {}",
    "  instruction-fragments: {}",
    "  packs: {}",
    "  agents: {}",
    "",
  ].join("\n"), "utf8");
  return root;
}
