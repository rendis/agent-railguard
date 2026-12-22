import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cli, cliPath, execute, goRepository } from "../helpers/cli.js";

// dist/cli.js is built once for the whole run by tests/global-setup.ts.
describe("production CLI contract: Git hooks", () => {
  it("activates declared Git hooks only after explicit sync approval and keeps existing paths", async () => {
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

      for (const args of [["status"], ["sync", "--plan-only"]]) {
        await cli([...args, "--cwd", repository.root]);
        expect(await hooksPath()).toBe("");
      }
      const sync = await cli(["sync", "--yes", "--cwd", repository.root]);
      expect(sync.code, sync.stdout + sync.stderr).toBe(0);
      expect(await hooksPath()).toBe(".railguard/hooks");
      await execute("git", ["-C", repository.root, "config", "core.hooksPath", ".husky"]);
      expect((await cli(["status", "--cwd", repository.root])).stderr).not.toContain("activated");
      expect(await hooksPath()).toBe(".husky");
    } finally {
      await repository.cleanup();
    }
  });

  it("blocks a protected change in the real pre-commit hook", async () => {
    const repository = await goRepository("protected-hook");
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
      const file = "vitest.config.ts";
      await writeFile(join(repository.root, file), "export default {};\n");
      const init = await cli(["init", "--add", "verification-profile:change-guard", "git-gate:pre-commit-check", "--harness", "codex", "--yes", "--cwd", repository.root]);
      expect(init.code, init.stdout + init.stderr).toBe(0);
      await git("add", ".");
      expect((await git("commit", "-qm", "configure railguard", "--no-verify")).code).toBe(0);
      await git("branch", "-M", "main");
      await git("checkout", "-qb", "feature");
      await writeFile(join(repository.root, file), "export default { test: {} };\n");
      await git("add", file);

      const blocked = await git("commit", "-qm", "test: change protected config");
      expect(blocked.code, blocked.output).not.toBe(0);
      expect(blocked.output).toContain(file);
      await expect(stat(join(repository.root, ".railguard/hooks/commit-msg"))).rejects.toMatchObject({ code: "ENOENT" });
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
      await writeFile(join(repository.root, "vitest.config.ts"), "export default {};\n");

      const whole = await cli(["check", "--changed", "--base", "main", "--cwd", repository.root]);
      expect(whole.code).toBe(8);
      expect(whole.stdout).toContain("vitest.config.ts");
      const staged = await cli(["check", "--changed", "--staged", "--base", "main", "--cwd", repository.root]);
      expect(staged.code, staged.stdout).toBe(0);
      expect(staged.stdout).toContain("Railguard check · staged changes since main");
      expect((await cli(["check", "--staged", "--base", "main", "--cwd", repository.root])).code).toBe(0);
      for (const command of ["check", "verify"]) {
        const checked = await cli([command, "--base", "main", "--cwd", repository.root]);
        expect(checked.code, checked.stdout).toBe(8);
        expect(checked.stdout).toContain("vitest.config.ts");
      }
    } finally {
      await repository.cleanup();
    }
  }, 60_000);

  it("leaves a profile out of the pre-push hook by its git_hooks input, while verify --changed still runs it", async () => {
    const repository = await goRepository("hook-profiles");
    const bin = await mkdtemp(join(tmpdir(), "railguard-go-"));
    try {
      await appendFile(join(repository.root, "go.mod"), "\nrequire github.com/go-gremlins/gremlins v0.9.1\n");
      const init = await cli([
        "init", "--add", "verification-profile:go-mutation", "--add", "git-gate:pre-push-verify", "--harness", "codex", "--yes",
        "--set", "verification-profile:go-mutation.git_hooks=[\"pre-commit\"]", "--cwd", repository.root,
      ]);
      expect(init.code, init.stdout + init.stderr).toBe(0);
      expect(await readFile(join(repository.root, ".railguard/hooks/pre-push"), "utf8"))
        .toContain(".railguard/bin/railguard verify --git-hook pre-push");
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
        `  *" unleash "*) echo run >> ${JSON.stringify(runs)}`,
        `    while [ "$#" -gt 0 ]; do [ "$1" = "-o" ] && printf '{"files":[]}' > "$2"; shift; done; exit 0 ;;`,
        "esac",
        `exec ${JSON.stringify(realGo)} "$@"`,
        "",
      ].join("\n"), { mode: 0o755 });
      const environment = { PATH: `${bin}:${process.env.PATH ?? ""}` };

      const prePush = await cli(["verify", "--git-hook", "pre-push", "--base", "main", "--cwd", repository.root], environment);
      expect(prePush.code, prePush.stdout + prePush.stderr).toBe(0);
      expect(prePush.stdout).toContain("Not selected for pre-push");
      expect(await stat(runs).catch(() => null)).toBeNull();

      const merge = await cli(["verify", "--changed", "--base", "main", "--cwd", repository.root], environment);
      expect(merge.code, merge.stdout + merge.stderr).toBe(0);
      expect(merge.stdout).toContain("0 mutant(s) killed on changed lines");
      expect((await readFile(runs, "utf8")).trim().split("\n")).toHaveLength(1);

      const preCommit = await cli(["verify", "--changed", "--git-hook", "pre-commit", "--base", "main", "--cwd", repository.root], environment);
      expect(preCommit.code, preCommit.stdout + preCommit.stderr).toBe(0);
      expect((await readFile(runs, "utf8")).trim().split("\n")).toHaveLength(2);

      expect((await cli(["verify", "--git-hook", "commit-msg", "--cwd", repository.root])).code).toBe(2);
      expect((await cli(["verify", "--changed", "--git-hook", "post-merge", "--cwd", repository.root])).code).toBe(2);
    } finally {
      await rm(bin, { recursive: true, force: true });
      await repository.cleanup();
    }
  }, 90_000);
});
