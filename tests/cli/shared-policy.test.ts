import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cli, cliPath, execute } from "../helpers/cli.js";

// A hub installs Railguard once and other repositories are checked out under it.
describe("production CLI contract: shared policy", () => {
  let hub: string;
  let tools: string;
  let environment: NodeJS.ProcessEnv;

  const write = async (path: string, content: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  };
  const git = async (root: string, ...args: string[]) => {
    try {
      const { stdout, stderr } = await execute("git", ["-C", root, "-c", "user.email=a@b", "-c", "user.name=t", ...args], { env: environment });
      return { code: 0, output: stdout + stderr };
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failure.code ?? 70, output: (failure.stdout ?? "") + (failure.stderr ?? "") };
    }
  };
  const repository = async (name: string, files: Record<string, string>, connection = "") => {
    const root = join(hub, ".work", "case", name);
    for (const [path, content] of Object.entries(files)) await write(join(root, path), content);
    await git(root, "init", "-q", "-b", "main");
    await git(root, "add", ".");
    expect((await git(root, "commit", "-qm", "start")).code).toBe(0);
    await git(root, "switch", "-qc", "feature");
    const connected = await cli(["connect", root], environment);
    expect(connected, connected.stderr).toMatchObject({ code: 0, stdout: expect.stringContaining(`${root}: checked on pre-commit and pre-push by the Railguard of ${hub}.\n`) as string });
    if (connection === "") expect(connected.stdout).not.toContain("WARNING");
    return root;
  };
  const draft = (name: string, ...lines: string[]) => name === "hub"
    ? write(join(hub, ".railguard/project.yaml"),
      ["schema: railguard/project/v1", "scope: repositories", "targets: [codex]", "selections:", ...lines, ""].join("\n"))
    : write(join(hub, ".railguard/repositories", `${name}.yaml`),
      ["schema: railguard/project/v1", "selections:", ...lines, ""].join("\n"));
  const policy = async (name: string, ...lines: string[]) => {
    await draft(name, ...lines);
    await git(hub, "add", ".");
    const commit = await git(hub, "commit", "-qm", "policy", "--no-verify");
    expect(commit.code, commit.output).toBe(0);
  };
  const report = async (...args: string[]) => {
    const run = await cli([...args, "--format", "json"], environment);
    return { code: run.code, ...JSON.parse(run.stdout) as {
      verdict: string;
      results: { profile: string; check: string; status: string; details: string[] }[];
      diagnostics: { code: string; message: string; action: string | null }[];
    } };
  };
  const goModule = {
    "go.mod": "module example.com/payments\n\ngo 1.24\n",
    "fee.go": "package payments\n\nfunc Fee(amount int) int { return amount / 10 }\n",
    "fee_test.go": "package payments\n\nimport \"testing\"\n\nfunc TestFee(t *testing.T) {\n\tif Fee(100) != 10 {\n\t\tt.Fatal(\"wrong fee\")\n\t}\n}\n",
  };

  beforeAll(async () => {
    hub = await realpath(await mkdtemp(join(tmpdir(), "railguard hub-")));
    tools = await mkdtemp(join(tmpdir(), "railguard-shim-"));
    await write(join(tools, "bin/railguard"), "");
    await writeFile(join(tools, "bin/railguard"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cliPath)} "$@"\n`);
    await execute("chmod", ["755", join(tools, "bin/railguard")]);
    environment = {
      ...process.env, PATH: `${join(tools, "bin")}:${process.env.PATH ?? ""}`, XDG_CACHE_HOME: join(tools, "cache"),
      NO_COLOR: "1", RAILGUARD_NO_UPDATE_CHECK: "1",
    };
    await write(join(hub, "README.md"), "# Hub\n");
    await write(join(hub, ".gitignore"), "/.work/\n");
    await git(hub, "init", "-q", "-b", "main");
    const init = await cli(["init", "--repositories", "go", "typescript", "--add", "verification-profile:change-guard", "--harness", "codex", "--yes", "--cwd", hub], environment);
    expect(init.code, init.stdout + init.stderr).toBe(0);
    expect(init.stdout).not.toContain("applicability-unverified");
    // Secrets are checked from the start. The commits of these tests go without: it downloads its tool.
    expect(await readFile(join(hub, ".railguard/project.yaml"), "utf8")).toContain("- ref: verification-profile:secret-guard");
    expect((await cli(["remove", "verification-profile:secret-guard", "--yes", "--cwd", hub], environment)).code).toBe(0);
    await git(hub, "add", ".");
    expect((await git(hub, "commit", "-qm", "policy")).code).toBe(0);
  }, 90_000);
  afterAll(async () => {
    await rm(hub, { recursive: true, force: true });
    await rm(tools, { recursive: true, force: true });
  });

  it("judges each repository by its own change and stacks", async () => {
    const root = await repository("payments", goModule);
    await write(join(root, "fee.go"), goModule["fee.go"].replace("/ 10", "/ 20"));
    await git(root, "add", ".");
    const broken = await git(root, "commit", "-qm", "break");
    expect(broken.code, broken.output).not.toBe(0);
    expect(broken.output).toContain("wrong fee");
    expect(broken.output).toContain(join(hub, ".railguard/project.yaml"));

    await write(join(root, "fee.go"), `${goModule["fee.go"]}\n// Fee is a tenth.\n`);
    await git(root, "add", ".");
    const fixed = await git(root, "commit", "-qm", "document");
    expect(fixed.code, fixed.output).toBe(0);

    // The hub has no Go module, and what is checked out under it is not its code.
    await write(join(hub, "README.md"), "# Hub two\n");
    await git(hub, "add", ".");
    const own = await git(hub, "commit", "-qm", "hub");
    expect(own.code, own.output).toBe(0);
    expect(own.output).not.toContain("go-quality/");
  }, 180_000);

  it("runs the full checks without a committed script", async () => {
    const root = await repository("full", goModule);
    const passing = await report("verify", "--cwd", root);
    expect(passing).toMatchObject({ code: 0, verdict: "passed" });
    expect(passing.results).toContainEqual(expect.objectContaining({ check: "test", status: "passed" }));
    await write(join(root, "fee.go"), goModule["fee.go"].replace("/ 10", "/ 20"));
    const failing = await report("verify", "--cwd", root);
    expect(failing).toMatchObject({ code: 8, verdict: "failed" });
    expect(failing.results.flatMap(result => result.details).join("\n")).toContain("wrong fee");
    expect((await git(root, "status", "--porcelain")).output.trim()).toBe("M fee.go");
  }, 180_000);

  it("changes for one repository only what its exception names", async () => {
    const hubPolicy = join(hub, ".railguard/project.yaml");
    const before = await readFile(hubPolicy, "utf8");
    const covered = (name: string) => ({
      "go.mod": `module example.com/${name}\n\ngo 1.24\n`,
      "internal/fee.go": "package internal\n\nfunc Fee(amount int) int { return amount / 10 }\n",
      "internal/fee_test.go": goModule["fee_test.go"].replace("package payments", "package internal"),
    });
    // Two of the three new lines are tested: 66.7% of the change.
    const grow = async (root: string) => {
      await write(join(root, "internal/fee.go"), `${covered("x")["internal/fee.go"]}\nfunc Two(a int) int { return a + 2 }\n\nfunc Three(a int) int { return a + 3 }\n\nfunc Four(a int) int { return a + 4 }\n`);
      await write(join(root, "internal/fee_test.go"), `${covered("x")["internal/fee_test.go"]}\nfunc TestMore(t *testing.T) {\n\tif Two(1) != 3 || Three(1) != 4 {\n\t\tt.Fatal("more")\n\t}\n}\n`);
    };
    const coverage = async (root: string) => (await report("verify", "--changed", "--cwd", root)).results
      .filter(({ check }) => check === "coverage").map(({ status }) => status);
    try {
      // The lint of go-assurance needs a configuration; the folder can hold it for every repository.
      await write(join(hub, ".railguard/repositories/.golangci.yml"), "version: \"2\"\n");
      const strict = await repository("strict", covered("strict"));
      const legacy = await repository("legacy", covered("legacy"));
      await grow(strict);
      await grow(legacy);
      await write(hubPolicy, before.replace("selections:\n", "selections:\n  - ref: verification-profile:go-assurance\n    inputs:\n      core_packages: [./internal/core/...]\n"));
      await policy("legacy", "  - ref: verification-profile:go-assurance", "    inputs:", "      other_min: [\"50\"]");
      expect(await coverage(strict)).toEqual(["failed"]);
      expect(await coverage(legacy)).toEqual(["passed"]);

      // Everything else still comes from the folder, also what it adds later.
      const judged = await report("check", "--cwd", legacy);
      expect(judged.results.map(({ profile }) => profile)).toEqual(expect.arrayContaining([
        "verification-profile:go-quality", "verification-profile:change-guard"]));
      expect(judged.diagnostics[0]!.message).toContain(`Judged by ${hubPolicy}, with the exceptions of ${join(hub, ".railguard/repositories/legacy.yaml")}.`);

      await policy("legacy", "  - ref: verification-profile:go-assurance", "    disabled: true");
      expect(await coverage(legacy)).toEqual([]);
      expect(await coverage(strict)).toEqual(["failed"]);

      // The push of a repository below runs both stages on its change.
      await policy("legacy", "  - ref: verification-profile:change-guard");
      const remote = join(tools, "legacy.git");
      await git(hub, "init", "-q", "--bare", "-b", "main", remote);
      await git(legacy, "remote", "add", "origin", remote);
      expect((await git(legacy, "push", "-q", "--no-verify", "origin", "main")).code).toBe(0);
      await git(legacy, "add", ".");
      await git(legacy, "commit", "-qm", "grow", "--no-verify");
      const pushed = await git(legacy, "push", "origin", "feature");
      expect(pushed.code, pushed.output).not.toBe(0);
      expect(pushed.output).toContain("66.7% (2/3) is below the required 80%");
    } finally {
      await write(hubPolicy, before);
      await rm(join(hub, ".railguard/repositories"), { recursive: true });
      await git(hub, "add", "-A");
      await git(hub, "commit", "-qm", "policy", "--no-verify");
    }
  }, 300_000);

  it("reports a wrong exception by its path instead of ignoring it", async () => {
    const root = await repository("ledger", { "notes.txt": "one\n" });
    await write(join(root, "notes.txt"), "two\n");
    const file = join(hub, ".railguard/repositories/ledger.yaml");
    for (const [content, reason] of [
      ["selections:\n  - ref: verification-profile:unknown\n", "is not present in this catalog"],
      ["selections:\n  - ref: git-gate:pre-push-verify\n", "belongs to the folder"],
      ["scope: repositories\nselections: []\n", "scope"],
      ["targets: [codex]\nselections: []\n", "targets"],
      ["selections: 3\n", "does not match railguard/project/v1"],
    ] as const) {
      await write(file, `schema: railguard/project/v1\n${content}`);
      await git(hub, "add", ".");
      expect((await git(hub, "commit", "-qm", "policy", "--no-verify")).code).toBe(0);
      const wrong = await report("check", "--cwd", root);
      expect(wrong.verdict, content).toBe("blocked");
      expect(wrong.diagnostics[0]!.message, content).toContain(reason);
      expect(wrong.diagnostics[0]!.action).toContain(file);
    }
    await rm(file);
    await git(hub, "add", "-A");
    await git(hub, "commit", "-qm", "policy", "--no-verify");
  }, 60_000);

  it("says where a repository names its own commands, and applies them to every worktree of it", async () => {
    const tool = (code: number) => `#!/bin/sh\nexit ${code}\n`;
    const root = await repository("adapter", {
      ".gitignore": "node_modules\n", "package.json": "{}\n", "tsconfig.json": "{}\n", "run.ts": "export const one = 1;\n",
      "node_modules/.bin/prettier": tool(1), "node_modules/.bin/eslint": tool(0), "node_modules/.bin/tsc": tool(0), "node_modules/.bin/jest": tool(0),
    });
    // A worktree of a case can have another directory name.
    const worktree = join(hub, ".work", "other", "adapter-uat");
    expect((await git(root, "worktree", "add", "-q", "-b", "uat", worktree)).code).toBe(0);
    await execute("cp", ["-R", join(root, "node_modules"), worktree]);
    await execute("chmod", ["-R", "755", join(worktree, "node_modules")]);
    await write(join(worktree, "run.ts"), "export const one = 2;\n");
    const judge = () => report("check", "--base", "HEAD", "--cwd", worktree);
    const file = join(hub, ".railguard/repositories/adapter.yaml");
    const before = await judge();
    expect(before.verdict).toBe("failed");
    expect(before.results.filter(({ status }) => status !== "passed").map(({ check }) => check)).toEqual(["format"]);
    expect(before.diagnostics.map(({ action }) => action)).toEqual([
      `If this repository uses other commands, set verification-profile:typescript-quality.format_command for it alone in ${file}, and commit that file.`,
    ]);
    await policy("adapter", "  - ref: verification-profile:typescript-quality", "    inputs:", '      format_command: ["disabled"]');
    const after = await judge();
    expect(after).toMatchObject({ verdict: "passed", diagnostics: [{ action: null }] });
    expect(after.diagnostics[0]!.message).toContain(`with the exceptions of ${file}`);
    // The file with the name of the checkout itself is more specific.
    await policy("adapter-uat", "  - ref: verification-profile:typescript-quality", "    inputs:", '      lint_command: ["false"]', '      format_command: ["disabled"]');
    const own = await judge();
    expect(own.verdict).toBe("failed");
    expect(own.diagnostics[0]!.message).toContain("adapter-uat.yaml");
    await rm(file);
    await rm(join(hub, ".railguard/repositories/adapter-uat.yaml"));
    await git(hub, "add", "-A");
    await git(hub, "commit", "-qm", "policy", "--no-verify");
  }, 60_000);

  it("blocks while the shared policy is not the reviewed one", async () => {
    const root = await repository("fees", goModule);
    await write(join(root, "fee.go"), goModule["fee.go"].replace("/ 10", "/ 20"));
    await git(root, "add", ".");
    const file = join(hub, ".railguard/project.yaml");
    const loose = ["hub", "  - ref: verification-profile:change-guard"] as const;
    const verdict = async () => {
      const { verdict: result, diagnostics } = await report("check", "--staged", "--base", "HEAD", "--cwd", root);
      return diagnostics.some(d => d.code === "verification.policy.unreviewed") ? diagnostics[0]!.action : result;
    };
    expect(await verdict()).toBe("failed");

    // The failing change must not pass because the policy lost the check, with nothing in its diff to tell.
    await draft(...loose);
    const commit = await git(root, "commit", "-qm", "break");
    expect(commit.code, commit.output).not.toBe(0);
    expect(commit.output).toContain(`The shared policy ${file} is not the reviewed one.`);
    expect(await verdict()).toContain("not committed");
    await git(hub, "update-index", "--skip-worktree", ".railguard/project.yaml");
    expect(await verdict()).toContain("not committed");
    await git(hub, "update-index", "--no-skip-worktree", ".railguard/project.yaml");
    await git(hub, "checkout", "-q", "--", ".railguard");

    // Nor because a new file, even an ignored one, takes precedence over it.
    await draft("fees", loose[1]);
    expect(await verdict()).toContain("not committed");
    await rm(join(hub, ".railguard/repositories/fees.yaml"));
    const nearer = join(hub, ".work/case/.railguard");
    await write(join(nearer, "project.yaml"), "schema: railguard/project/v1\nscope: repositories\ntargets: []\nselections: []\n");
    expect(await verdict()).toContain("not committed");
    await rm(nearer, { recursive: true });

    // With a remote, its default branch holds the reviewed policy.
    const remote = await mkdtemp(join(tools, "remote-"));
    await git(remote, "init", "-q", "--bare", "-b", "main");
    await git(hub, "remote", "add", "origin", remote);
    try {
      expect(await verdict()).toContain("default branch of origin is not available");
      expect((await git(hub, "push", "-q", "--no-verify", "origin", "main")).code).toBe(0);
      expect(await verdict()).toBe("failed");
      await git(hub, "switch", "-qc", "loosen");
      await write(join(hub, "note.md"), "unrelated\n");
      await git(hub, "add", ".");
      await git(hub, "commit", "-qm", "note", "--no-verify");
      expect(await verdict()).toBe("failed");
      await policy(...loose);
      expect(await verdict()).toContain("commits that origin/main does not have");
      await git(hub, "push", "-q", "--no-verify", "origin", "loosen:main");
      expect(await verdict()).toBe("passed");
      // An older reviewed policy is a reviewed one.
      await git(hub, "switch", "-q", "main");
      expect(await verdict()).toBe("failed");
    } finally {
      await git(hub, "switch", "-q", "main");
      await git(hub, "remote", "remove", "origin");
    }
  }, 180_000);

  it("leaves a repository with its own policy to it", async () => {
    const root = await repository("own", { "vitest.config.ts": "export default {};\n" });
    expect((await cli(["connect", "--off", root], environment)).stdout).toContain("disconnected");
    const init = await cli(["init", "--add", "verification-profile:change-guard", "--set", 'verification-profile:change-guard.finding_policy=["protected-config=off"]', "--harness", "codex", "--yes", "--cwd", root]);
    expect(init.code, init.stdout + init.stderr).toBe(0);
    await git(root, "add", ".");
    await git(root, "commit", "-qm", "configure railguard", "--no-verify");
    await write(join(root, "vitest.config.ts"), "export default { test: {} };\n");
    const run = await report("check", "--cwd", root);
    expect(run).toMatchObject({ verdict: "passed", diagnostics: [] });
    expect(await cli(["connect", root], environment)).toMatchObject({ code: 0, stdout: `${root}: already checked by its own Railguard.\n` });
    // The hub's hook defers to it too: the shared policy would block this file.
    await git(root, "config", "core.hooksPath", join(hub, ".railguard/hooks"));
    await git(root, "add", "vitest.config.ts");
    const commit = await git(root, "commit", "-qm", "test: configure");
    expect(commit.code, commit.output).toBe(0);
    await git(root, "config", "--unset", "core.hooksPath");
    expect((await cli(["connect", root], environment)).stdout).toContain(`by the Railguard of ${root}.`);
    await write(join(root, "vitest.config.ts"), "export default { test: { bail: 1 } };\n");
    const connected = await git(root, "commit", "-qam", "test: bail");
    expect(connected.code, connected.output).toBe(0);
    expect(connected.output).toContain("change-guard/integrity");
    expect(connected.output).not.toContain("Judged by");
  }, 60_000);

  it("installs one configuration for the repositories below and nothing about the folder's own code", async () => {
    expect(await readFile(join(hub, ".railguard/project.yaml"), "utf8")).toMatch(/^schema: .*\nscope: repositories\ntargets:/u);
    // The skills of the chosen languages serve every session opened in the folder.
    await expect(stat(join(hub, ".agents/skills/develop-go-hexagonal-service/SKILL.md"))).resolves.toBeDefined();
    // An agent working from the folder checks the repository it changed, with the folder's launcher.
    // Before delivery it runs what the push will: a passing check says nothing of the slower stage.
    const instructions = await readFile(join(hub, "AGENTS.md"), "utf8");
    expect(instructions).toContain("`.railguard/bin/railguard --cwd <repository> check --changed` as you work");
    expect(instructions).toContain("`.railguard/bin/railguard --cwd <repository> verify --changed` before delivery");
    // A push judges its change: the repositories below may already fail in full.
    expect(await readFile(join(hub, ".railguard/hooks/pre-push"), "utf8")).toContain("railguard verify --changed --git-hook pre-push");
    await expect(stat(join(hub, ".railguard/verify.sh"))).rejects.toMatchObject({ code: "ENOENT" });
    const status = await cli(["status", "--cwd", hub, "--format", "json"], environment);
    expect(JSON.parse(status.stdout)).toMatchObject({ verdict: "READY", repository: { scope: "repositories", integrity: "clean" } });
    const sync = await cli(["sync", "--check", "--cwd", hub], environment);
    expect(sync.code, sync.stdout).toBe(0);
    const unknown = await cli(["init", "--repositories", "cobol", "--plan-only", "--cwd", hub], environment);
    expect(unknown.code).toBe(2);
    expect(unknown.stdout).toContain("Unknown language: cobol. Use go, java, python, rust, typescript.");
  }, 60_000);

  it("connects one worktree without touching its clone or the hooks it has", async () => {
    const clone = join(tools, "clone");
    for (const [path, content] of Object.entries(goModule)) await write(join(clone, path), content);
    await git(clone, "init", "-q", "-b", "main");
    await git(clone, "add", ".");
    await git(clone, "commit", "-qm", "start");
    const ran = join(tools, "existing-hook-ran");
    await write(join(clone, ".git/hooks/pre-commit"), `#!/bin/sh\ntouch ${JSON.stringify(ran)}\n`);
    await execute("chmod", ["755", join(clone, ".git/hooks/pre-commit")]);
    const before = await readFile(join(clone, ".git/config"), "utf8");
    const worktree = join(hub, ".work/it's a case/clone");
    await git(clone, "worktree", "add", "-q", "-b", "fee", worktree);
    const connect = (...args: string[]) => cli(["connect", ...args], environment);
    expect((await connect(worktree)).code).toBe(0);
    expect((await connect(worktree)).code).toBe(0);

    await write(join(worktree, "fee.go"), goModule["fee.go"].replace("/ 10", "/ 20"));
    await git(worktree, "add", ".");
    const broken = await git(worktree, "commit", "-qm", "break");
    expect(broken.code, broken.output).not.toBe(0);
    expect(broken.output).toContain("wrong fee");
    await expect(stat(ran)).resolves.toBeDefined();

    // The clone is outside the folder, so nothing there may run or need its Railguard.
    await write(join(clone, "fee.go"), goModule["fee.go"].replace("/ 10", "/ 30"));
    const inClone = await git(clone, "commit", "-qam", "clone");
    expect(inClone.code, inClone.output).toBe(0);
    expect(inClone.output).not.toContain("ailguard");

    // The settings follow a clone that moves, and a hook that is gone stops the commit.
    const moved = join(tools, "moved");
    await rename(clone, moved);
    await git(moved, "worktree", "repair", worktree);
    expect((await git(worktree, "commit", "-qm", "break")).output).toContain("wrong fee");
    await rename(join(hub, ".railguard/hooks/pre-commit"), join(hub, "pre-commit"));
    const missing = await git(worktree, "commit", "-qm", "break");
    await rename(join(hub, "pre-commit"), join(hub, ".railguard/hooks/pre-commit"));
    expect(missing.code, missing.output).not.toBe(0);

    expect((await connect("--off", worktree)).code).toBe(0);
    expect(await readFile(join(moved, ".git/config"), "utf8")).toBe(before);
    expect((await git(worktree, "commit", "-qm", "break")).code).toBe(0);
  }, 180_000);

  it("says when nothing will check a commit", async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), "railguard-outside-")));
    const connect = (path: string) => cli(["connect", path], environment);
    try {
      expect((await connect(outside)).stderr).toContain("is not the root of a Git checkout");
      await git(outside, "init", "-q");
      expect(await connect(outside)).toMatchObject({ code: 4, stdout: expect.stringContaining("NOT connected, no directory above it") as string });
      await write(join(outside, ".railguard/project.yaml"), "schema: railguard/project/v1\ntargets: []\nselections: []\n");
      expect(await connect(outside)).toMatchObject({ code: 4, stdout: expect.stringContaining("not installed. Run railguard sync --yes") as string });
      // A repository inside one that configures only itself is not covered by it.
      const inner = join(outside, "inner");
      await write(join(inner, "a.txt"), "a\n");
      await git(inner, "init", "-q");
      expect((await connect(inner)).code).toBe(4);
      expect(await report("check", "--cwd", inner)).toMatchObject({ diagnostics: [{ code: "verification.project.uninitialized" }] });
      expect((await connect(join(outside, "missing"))).code).toBe(2);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }, 60_000);

  it("says at connection that its commits are blocked or that a language has no checks", async () => {
    const root = await repository("mixed", { ...goModule, "tool/pyproject.toml": "[project]\nname = \"tool\"\nversion = \"1\"\n" }, "checked");
    const connect = async () => (await cli(["connect", root], environment)).stdout;
    expect(await connect()).toContain(`WARNING: nothing checks its python code. To add those checks, run in ${hub}: railguard init --repositories python --yes`);
    await draft("mixed", "  - ref: verification-profile:python-quality");
    const uncommitted = await connect();
    expect(uncommitted).toContain("Its commits are blocked for now.");
    expect(uncommitted).not.toContain("WARNING");
    // Turning a language off for one repository is a decision, not a gap.
    await policy("mixed", "  - ref: verification-profile:python-quality", "    disabled: true");
    expect(await connect()).not.toContain("WARNING");
  }, 90_000);

  it("refuses to configure a folder of repositories as if it were one", async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), "railguard-folder-")));
    const init = async (...args: string[]) => await cli(["init", ...args, "--harness", "codex", "--yes", "--cwd", folder], environment);
    try {
      for (const [path, content] of Object.entries(goModule)) await write(join(folder, "repos/payments", path), content);
      await git(folder, "init", "-q");
      await git(join(folder, "repos/payments"), "init", "-q");
      for (const wrong of [["--recommended"], ["--add", "verification-profile:go-quality"]]) {
        const refused = await init(...wrong);
        expect(refused.code).toBe(2);
        expect(refused.stdout).toContain("only repositories below it: repos/payments.");
        expect(refused.stdout).toContain("Run railguard init --repositories go --harness codex --yes.");
      }
      const unnamed = await init("--repositories");
      expect(unnamed.code).toBe(2);
      expect(unnamed.stdout).toContain("Run railguard init --repositories go --harness codex --yes.");
      await expect(stat(join(folder, ".railguard"))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await init("--repositories", "go")).code).toBe(0);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }, 60_000);

  it("connects every repository below when the folder is configured, and lets go of them when it is not", async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), "railguard-all-")));
    const run = (...args: string[]) => cli([...args, "--cwd", folder], environment);
    const start = async (path: string, files: Record<string, string>) => {
      const root = join(folder, ".work", path);
      for (const [file, content] of Object.entries(files)) await write(join(root, file), content);
      await git(root, "init", "-q", "-b", "main");
      await git(root, "add", ".");
      await git(root, "commit", "-qm", "start");
      return root;
    };
    const connected = async (root: string) => (await git(root, "config", "--get-regexp", "^hook\\.railguard.*command$")).output;
    try {
      await git(folder, "init", "-q", "-b", "main");
      await write(join(folder, ".gitignore"), "/.work/\n");
      expect(await run("connect")).toMatchObject({ code: 0, stdout: `No repository is checked out below ${folder}\n` });
      const first = await start("a case/payments", goModule);
      const own = await start("b/own", { "a.txt": "a\n" });
      expect((await cli(["init", "--add", "verification-profile:change-guard", "--harness", "codex", "--yes", "--cwd", own], environment)).code).toBe(0);
      const init = await run("init", "--repositories", "go", "--harness", "codex", "--yes");
      expect(init.code, init.stdout + init.stderr).toBe(0);
      expect(init.stdout).toContain("a case/payments: checked on pre-commit and pre-push.\n");
      expect(init.stdout).toContain("b/own: already checked by its own Railguard.\n");
      expect(init.stdout.split("Its commits are blocked for now.")).toHaveLength(2);
      expect((await run("remove", "verification-profile:secret-guard", "--yes")).code).toBe(0);
      await git(folder, "add", ".");
      expect((await git(folder, "commit", "-qm", "policy")).code).toBe(0);
      await write(join(first, "fee.go"), goModule["fee.go"].replace("/ 10", "/ 20"));
      expect((await git(first, "commit", "-qam", "break")).output).toContain("wrong fee");

      // Git does not share hooks: whoever clones the folder connects its own commits with the same command.
      const clone = join(folder, ".work/clone");
      expect((await git(folder, "clone", "-q", folder, clone)).code).toBe(0);
      const reconnect = async () => (await cli(["connect", "--cwd", clone], environment)).stdout;
      expect(await reconnect()).toBe("This folder: checked on pre-commit and pre-push.\n");
      expect(await connected(clone)).toContain(join(clone, ".railguard/hooks/pre-commit"));
      expect((await git(clone, "commit", "-q", "--allow-empty", "-m", "own")).output).toContain("Railguard check");
      expect((await cli(["remove", "--all", "--yes", "--cwd", clone], environment)).code).toBe(0);
      expect(await connected(clone)).toContain(join(folder, ".railguard/hooks/pre-commit"));
      await rm(clone, { recursive: true, force: true });

      // One checked out later joins with the same command, whatever its case is called.
      const later = await start("another/tool", { "pyproject.toml": "[project]\nname = \"tool\"\nversion = \"1\"\n" });
      const again = await run("connect");
      expect(again).toMatchObject({ code: 0 });
      expect(again.stdout).toContain("another/tool: checked on pre-commit and pre-push.\n  WARNING: nothing checks its python code.");
      expect(await connected(later)).toContain(join(folder, ".railguard/hooks/pre-commit"));

      expect((await run("connect", "--off")).stdout).toBe(".work/a case/payments: disconnected.\n.work/another/tool: disconnected.\n");
      expect(await connected(first)).toBe("");
      const json = await run("init", "--repositories", "python", "--yes", "--format", "json");
      expect(JSON.parse(json.stdout)).toMatchObject({ repository: { scope: "repositories" } });
      expect(await connected(first)).not.toBe("");
      const removed = await run("remove", "--all", "--yes");
      expect(removed.code, removed.stdout).toBe(0);
      expect(await connected(folder) + await connected(first) + await connected(later)).toBe("");
      expect((await git(first, "commit", "-qam", "break")).code).toBe(0);
      expect((await git(own, "config", "core.hooksPath")).output.trim()).toBe(".railguard/hooks");
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }, 120_000);

  it("blocks a repository no policy covers", async () => {
    const outside = await mkdtemp(join(tmpdir(), "railguard-outside-"));
    try {
      await git(outside, "init", "-q");
      expect(await report("check", "--cwd", outside)).toMatchObject({
        verdict: "blocked", diagnostics: [{ code: "verification.project.uninitialized" }],
      });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});
