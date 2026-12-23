import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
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
  const repository = async (name: string, files: Record<string, string>) => {
    const root = join(hub, ".work", "case", name);
    for (const [path, content] of Object.entries(files)) await write(join(root, path), content);
    await git(root, "init", "-q", "-b", "main");
    await git(root, "add", ".");
    expect((await git(root, "commit", "-qm", "start")).code).toBe(0);
    await git(root, "switch", "-qc", "feature");
    await git(root, "config", "core.hooksPath", join(hub, ".railguard/hooks"));
    return root;
  };
  const draft = (name: string, ...lines: string[]) => write(join(hub, ".railguard/repositories", `${name}.yaml`),
    ["schema: railguard/project/v1", "targets: []", "selections:", ...lines, ""].join("\n"));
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
    const init = await cli(["init", "--add", "git-gate:pre-commit-check", "verification-profile:change-guard", "--harness", "codex", "--yes", "--cwd", hub]);
    expect(init.code, init.stdout + init.stderr).toBe(0);
    await policy("default", "  - ref: verification-profile:change-guard", "  - ref: verification-profile:go-quality", "  - ref: verification-profile:typescript-quality");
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
    expect(broken.output).toContain(join(hub, ".railguard/repositories/default.yaml"));

    await write(join(root, "fee.go"), `${goModule["fee.go"]}\n// Fee is a tenth.\n`);
    await git(root, "add", ".");
    const fixed = await git(root, "commit", "-qm", "document");
    expect(fixed.code, fixed.output).toBe(0);

    // The hub has no Go module, and what is checked out under it is not its code.
    await write(join(hub, "README.md"), "# Hub two\n");
    await git(hub, "add", ".");
    const own = await git(hub, "commit", "-qm", "hub");
    expect(own.code, own.output).toBe(0);
    expect(own.output).not.toContain("go-quality");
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

  it("prefers the policy named after the repository and reports a wrong one by its path", async () => {
    const root = await repository("ledger", { "notes.txt": "one\n" });
    await write(join(root, "notes.txt"), "two\n");
    expect((await report("check", "--cwd", root)).results.map(result => result.profile)).toEqual(
      expect.arrayContaining(["verification-profile:change-guard"]));
    await policy("ledger", "  - ref: verification-profile:python-quality");
    // Nothing applies: the report says so instead of an unexplained pass.
    expect(await report("check", "--cwd", root)).toMatchObject({
      verdict: "passed", results: [{ profile: "verification-profile:python-quality", check: "scope", status: "skipped" }],
    });
    await policy("ledger", "  - ref: verification-profile:unknown");
    const wrong = await report("check", "--cwd", root);
    expect(wrong.verdict).toBe("blocked");
    expect(wrong.diagnostics[0]!.action).toContain(join(hub, ".railguard/repositories/ledger.yaml"));
  }, 60_000);

  it("blocks while the shared policy is not the reviewed one", async () => {
    const root = await repository("fees", goModule);
    await write(join(root, "fee.go"), goModule["fee.go"].replace("/ 10", "/ 20"));
    await git(root, "add", ".");
    const file = join(hub, ".railguard/repositories/default.yaml");
    const loose = ["default", "  - ref: verification-profile:change-guard"] as const;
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
    await git(hub, "update-index", "--skip-worktree", ".railguard/repositories/default.yaml");
    expect(await verdict()).toContain("not committed");
    await git(hub, "update-index", "--no-skip-worktree", ".railguard/repositories/default.yaml");
    await git(hub, "checkout", "-q", "--", ".railguard");

    // Nor because a new file, even an ignored one, takes precedence over it.
    await draft("fees", loose[1]);
    expect(await verdict()).toContain("not committed");
    await rm(join(hub, ".railguard/repositories/fees.yaml"));
    const nearer = join(hub, ".work/case/.railguard");
    await write(join(nearer, "repositories/default.yaml"), "schema: railguard/project/v1\ntargets: []\nselections: []\n");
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
    await git(root, "config", "--unset", "core.hooksPath");
    const init = await cli(["init", "--add", "verification-profile:change-guard", "--set", 'verification-profile:change-guard.finding_policy=["protected-config=off"]', "--harness", "codex", "--yes", "--cwd", root]);
    expect(init.code, init.stdout + init.stderr).toBe(0);
    await git(root, "add", ".");
    await git(root, "commit", "-qm", "configure railguard", "--no-verify");
    await write(join(root, "vitest.config.ts"), "export default { test: {} };\n");
    const run = await report("check", "--cwd", root);
    expect(run).toMatchObject({ verdict: "passed", diagnostics: [] });
    // The hub's hook defers to it too: the shared policy would block this file.
    await git(root, "config", "core.hooksPath", join(hub, ".railguard/hooks"));
    await git(root, "add", "vitest.config.ts");
    const commit = await git(root, "commit", "-qm", "test: configure");
    expect(commit.code, commit.output).toBe(0);
  }, 60_000);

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
