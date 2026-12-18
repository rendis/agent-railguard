import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cli, cliPath, execute, goRepository } from "../helpers/cli.js";

// dist/cli.js is built once for the whole run by tests/global-setup.ts.
describe("production CLI contract: Git hooks and the pull request gate", () => {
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
});
