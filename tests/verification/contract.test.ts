import { chmod, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { cli, execute } from "../helpers/cli.js";
import { createTempRepository } from "../helpers/temp-repository.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function project(selections: string, files: Record<string, string>) {
  const { root, cleanup } = await createTempRepository({
    ...files,
    ".railguard/project.yaml": `schema: railguard/project/v1
targets: []
selections:
${selections}
`,
  });
  cleanups.push(cleanup);
  const git = (...args: string[]) => execute("git", args, { cwd: root });
  await git("init", "-q", "-b", "main");
  return {
    root, git,
    run: (...args: string[]) => cli([...args, "--cwd", root, "--format", "json"]),
    ci: () => execute("sh", [".railguard/verify.sh", "verify"], { cwd: root }),
    read: (path: string) => readFile(join(root, path), "utf8"),
    write: (path: string, bytes: string) => writeFile(join(root, path), bytes),
  };
}

const modules = { "a/go.mod": "module example.org/a\n", "b/go.mod": "module example.org/b\n" };
const boundaries = `  - ref: verification-profile:architecture
    inputs:
      architecture_command: ["echo checked >> runs"]`;

it("runs real project roots named like inherited properties with independent overrides", { tags: ["portable"] }, async () => {
  const p = await project(boundaries + `
projects:
  other:
    inputs:
      verification-profile:architecture:
        architecture_command: ["echo override >> runs"]`, {
    "constructor/go.mod": "module example.org/unknown\n",
    "other/go.mod": "module example.org/other\n",
  });
  const setup = await p.run("sync", "--yes");
  expect(setup.code, setup.stdout).toBe(0);
  expect((await p.run("check")).code).toBe(0);
  await p.ci();
  expect(await p.read("constructor/runs")).toBe("checked\nchecked\n");
  expect(await p.read("other/runs")).toBe("override\noverride\n");
});

it("uses the nearest project tool in a nested unit and in exported CI without Git metadata", { tags: ["portable"] }, async () => {
  const tool = "node_modules/.bin/verify-unit";
  const p = await project(`  - ref: verification-profile:typescript-quality
    inputs:
      format_command: [disabled]
      lint_command: [disabled]
      typecheck_command: [disabled]
      test_command: [verify-unit]`, {
    "apps/web/package.json": "{}",
    "apps/web/tsconfig.json": "{}",
    [tool]: "#!/bin/sh\necho root >> calls\n",
    ["apps/" + tool]: "#!/bin/sh\necho parent >> calls\n",
  });
  await chmod(join(p.root, tool), 0o755);
  await chmod(join(p.root, "apps", tool), 0o755);
  expect((await p.run("sync", "--yes")).code).toBe(0);
  expect((await p.run("check")).code).toBe(0);
  await rename(join(p.root, ".git"), join(p.root, "metadata"));
  await p.ci();
  await unlink(join(p.root, "apps", tool));
  await p.ci();
  await unlink(join(p.root, tool));
  await expect(p.ci()).rejects.toMatchObject({ code: 4 });
  expect(await p.read("apps/web/calls")).toBe("parent\nparent\nroot\n");
});

it("keeps the project's wrapper in exported CI without Git metadata", { tags: ["portable"] }, async () => {
  const p = await project(`  - ref: verification-profile:architecture
    inputs:
      architecture_command: ["{nearest:mvnw|false}"]`, {
    "apps/orders/pom.xml": "<project/>",
    "mvnw": "#!/bin/sh\necho tested >> calls\n",
  });
  await chmod(join(p.root, "mvnw"), 0o755);
  expect((await p.run("sync", "--yes")).code).toBe(0);
  expect((await p.run("check")).code).toBe(0);
  await rename(join(p.root, ".git"), join(p.root, "metadata"));
  await p.ci();
  expect(await p.read("apps/orders/calls")).toBe("tested\ntested\n");
});

it("rejects a blank optional command before it can report success or replace a working CI script", { tags: ["portable"] }, async () => {
  const p = await project(`  - ref: verification-profile:typescript-quality
    inputs:
      format_command: [disabled]
      lint_command: [disabled]
      typecheck_command: [disabled]
      test_command: ["echo test >> runs"]`, { "package.json": "{}", "tsconfig.json": "{}", "index.ts": "export const value = 0;" });
  expect((await p.run("sync", "--yes")).code).toBe(0);
  await p.ci();
  const config = ".railguard/project.yaml";
  await p.write(config, (await p.read(config)).replace("echo test >> runs", "   "));
  for (const args of [["sync", "--yes"], ["check"], ["verify"]]) {
    const result = await p.run(...args);
    expect.soft(result.code, result.stdout).toBe(5);
    expect.soft(result.stdout).toContain("test_command");
  }
  await expect(p.ci()).rejects.toMatchObject({ code: 4, stderr: expect.stringContaining("project.yaml") });
  expect(await p.read("runs")).toBe("test\n");
});

it("can fix a previously accepted blank command without dropping the base guard", { tags: ["portable"] }, async () => {
  const policy = `  - ref: verification-profile:architecture
    inputs:
      architecture_command: ["   "]`;
  const p = await project(policy + `
  - ref: verification-profile:change-guard
    inputs:
      protected_paths: [protected.go]`, { "go.mod": "module example.org/service\n", "protected.go": "package app\n" });
  await p.git("add", ".");
  await p.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  const path = ".railguard/project.yaml";
  const fix = (await p.read(path)).split("  - ref: verification-profile:change-guard")[0]!.replace('"   "', '"echo checked"');
  await p.write(path, fix);
  await p.git("add", path);
  const check = () => p.run("check", "--staged", "--git-hook", "pre-commit");
  const fixed = await check();
  expect(fixed.code, fixed.stdout).toBe(0);
  await p.write("protected.go", "package app\nconst changed = 1\n");
  await p.git("add", "protected.go");
  const blocked = await check();
  expect(blocked.code, blocked.stdout).toBe(8);
  expect(blocked.stdout).toContain("protected.go: protected path changed");
});

it("separates the declared pytest service directory from both default suites, per project", { tags: ["portable"] }, async () => {
  const p = await project(`  - ref: verification-profile:python-quality
    inputs:
      format_command: [disabled]
      lint_command: [disabled]
      typecheck_command: [disabled]
  - ref: verification-profile:python-assurance
  - ref: verification-profile:python-e2e
projects:
  custom:
    inputs:
      verification-profile:python-e2e:
        e2e_command: ["pytest acceptance --junitxml={reports}/junit.xml"]`, {
    "service/pyproject.toml": '[project]\nname = "service"\n', "custom/pyproject.toml": '[project]\nname = "custom"\n',
    "service/price.py": "price = 10\n", "custom/price.py": "price = 20\n",
    ".venv/bin/pytest": `#!/bin/sh
echo "$*" >> calls
for arg; do
  case "$arg" in
    --junitxml=*) echo '<testsuite><testcase/></testsuite>' > "\${arg#*=}" ;;
    --cov-report=xml:*) echo '<coverage><packages><package><classes><class filename="price.py"><lines><line number="1" hits="1"/></lines></class></classes></package></packages></coverage>' > "\${arg#*:}" ;;
  esac
done
`,
  });
  await chmod(join(p.root, ".venv/bin/pytest"), 0o755);
  const result = await p.run("sync", "--yes");
  expect(result.code, result.stdout).toBe(0);
  for (const stage of ["check", "verify", "ci"]) {
    if (stage === "ci") await p.ci();
    else {
      const run = await p.run(stage, "--changed");
      expect(run.code, run.stdout).toBe(0);
    }
    for (const unit of ["service", "custom"]) {
      const calls = (await p.read(unit + "/calls")).trimEnd().split("\n");
      expect.soft(calls).toHaveLength(stage === "check" ? 1 : 2);
      const unitArgs = calls.filter(line => !line.includes("--junitxml=")).join();
      // Explicit pytest testpaths bypass --ignore during collection.
      expect.soft(unitArgs.includes("--ignore=tests/e2e")).toBe(unit === "service");
      expect.soft(unitArgs.includes("--deselect=tests/e2e/")).toBe(unit === "service");
      if (stage !== "check") {
        expect.soft(unitArgs).toContain("--cov");
        expect.soft(calls).toContainEqual(expect.stringContaining((unit === "service" ? "tests/e2e" : "acceptance") + " --junitxml="));
      }
      await p.write(unit + "/calls", "");
    }
  }
});

it("allows a dotless Go dependency only when declared explicitly", { tags: ["portable"], timeout: 60_000 }, async () => {
  const p = await project(`  - ref: verification-profile:go-architecture
    inputs:
      core_allowed_imports: [other]`, {
    "go.mod": "module example.org/app\n\ngo 1.24\nrequire other v0.0.0\nreplace other => ./other\n",
    "other/go.mod": "module other\n\ngo 1.24\n",
    "other/internal/core/util.go": "package core\n",
    "other/util.go": "package other\n",
    "internal/core/app.go": 'package core\nimport _ "other"\n',
  });
  const setup = await p.run("sync", "--yes");
  expect(setup.code, setup.stdout).toBe(0);
  expect((await p.run("check")).code).toBe(0);
  await p.ci();
});

it("keeps standalone Go guidance independent of executable checks and Git gates", { tags: ["portable"] }, async () => {
  const p = await project("  - ref: skill:review-go-quality", { "go.mod": "module example.org/shop\n" });
  await p.write(".railguard/project.yaml", (await p.read(".railguard/project.yaml")).replace("targets: []", "targets: [codex]"));
  const result = await p.run("sync", "--yes");
  expect(result.code, result.stdout).toBe(0);
  expect(await p.read("AGENTS.md")).toContain("SKILL.md");
  await expect(p.read(".railguard/hooks/pre-commit")).rejects.toMatchObject({ code: "ENOENT" });
  await expect(p.read(".railguard/verify.sh")).rejects.toMatchObject({ code: "ENOENT" });
  await expect(p.git("config", "--local", "--get", "core.hooksPath")).rejects.toMatchObject({ code: 1 });
});

it.each([false, true])("allows normal sync while honoring explicit protection from the base (protected=%s)", { tags: ["portable"] }, async protect => {
  const guard = "  - ref: verification-profile:change-guard";
  const p = await project(guard + (protect ? '\n    inputs:\n      protected_paths: [".railguard/project.yaml"]' : ""), modules);
  await p.git("add", ".");
  await p.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  await p.write(".railguard/project.yaml", `schema: railguard/project/v1\ntargets: []\nselections:\n${guard}\n${boundaries}\n`);
  expect((await p.run("sync", "--yes")).code).toBe(0);
  await p.git("add", ".");
  const result = await p.run("check", "--staged", "--git-hook", "pre-commit");
  expect(result.code, result.stdout).toBe(protect ? 8 : 0);
  if (protect) expect(result.stdout).toContain(".railguard/project.yaml: protected path changed");
});

it.each([
  ["a missing root command", `  - ref: verification-profile:architecture
projects:
  a:
    inputs:
      verification-profile:architecture:
        architecture_command: ["echo checked >> runs"]`, "architecture_command"],
  ["a missing E2E package", boundaries + "\n  - ref: verification-profile:go-e2e", "packages"],
  ["an unmatched profile", boundaries + "\n  - ref: verification-profile:typescript-quality", "typescript-quality"],
  ["an invalid override", boundaries + `
projects:
  nowhere:
    inputs:
      verification-profile:architecture:
        architecture_command: ["false"]`, "nowhere"],
])("keeps local and standalone CI blocked on %s", { tags: ["portable"] }, async (_, selections, issue) => {
  const p = await project(selections, modules);
  const sync = await p.run("sync", "--yes");
  const verify = await p.run("verify");
  expect.soft(verify.code, verify.stdout).toBe(4);
  expect.soft(verify.stdout).toContain(issue);
  expect.soft(sync.code, sync.stdout).toBe(4);
  await expect(p.ci()).rejects.toMatchObject({ code: 4, stderr: expect.stringContaining(issue) });
  await expect(p.read("a/runs")).rejects.toMatchObject({ code: "ENOENT" });
});

it("is blocked consistently until the user supplies the missing input, then runs the same service checks", { tags: ["portable"] }, async () => {
  const p = await project("  - ref: verification-profile:architecture", modules);
  await p.run("sync", "--yes");
  for (const command of ["status", "doctor", "check", "verify"]) {
    const result = await p.run(command);
    expect.soft(result.code, command).toBe(4);
    expect.soft(result.stdout).toContain("architecture_command");
  }
  const fix = await p.run("init", "--set", 'verification-profile:architecture.architecture_command=["echo ok >> runs"]', "--yes");
  expect(fix.code, fix.stdout).toBe(0);
  expect((await p.run("doctor")).code).toBe(0);
  expect((await p.run("verify")).code).toBe(0);
  await p.ci();
  for (const unit of ["a", "b"]) expect(await p.read(unit + "/runs")).toBe("ok\nok\n");
});

it.skipIf(process.platform === "win32")("doctor names the tools the selected checks lack, and check agrees", async () => {
  const p = await project("  - ref: verification-profile:typescript-quality", {
    "package.json": "{}", "tsconfig.json": "{}", "index.ts": "export const value = 0;\n",
    "machine/tsc": "#!/bin/sh\nexit 0\n",
    "node_modules/.bin/prettier": "#!/bin/sh\nexit 0\n",
  });
  for (const tool of ["machine/tsc", "node_modules/.bin/prettier"]) await chmod(join(p.root, tool), 0o755);
  const run = (command: string) => cli([command, "--cwd", p.root, "--format", "json"], { PATH: `${join(p.root, "machine")}:${process.env.PATH ?? ""}` });
  expect((await run("doctor")).stdout).toContain('"tools"');
  expect((await p.run("sync", "--yes")).code).toBe(0);

  const lacking = await run("doctor");
  expect(lacking.code, lacking.stdout).toBe(4);
  const report = JSON.parse(lacking.stdout) as { verdict: string; data: { checks: unknown[] }; diagnostics: { code: string; message: string; evidence: string[] }[] };
  expect(report.verdict).toBe("READINESS_BLOCKED");
  expect(report.data.checks).toContainEqual({ id: "tools", status: "failed", message: "Not installed: eslint or oxlint, tsc, vitest or jest." });
  expect(report.diagnostics.filter(({ code }) => code === "readiness.tool.missing").map(({ evidence }) => evidence))
    .toEqual([["typescript-quality/lint [.]"], ["typescript-quality/types [.]"], ["typescript-quality/test [.]"]]);
  expect((await run("check")).code).toBe(4);

  for (const tool of ["eslint", "tsc", "vitest"]) await writeFile(join(p.root, "node_modules/.bin", tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  expect((await run("doctor")).code).toBe(0);
  expect((await run("check")).code).toBe(0);
});

it("removes only overrides for profiles that leave the resolved graph", async () => {
  const p = await project(boundaries + `
  - ref: verification-profile:go-quality
projects:
  a:
    inputs:
      verification-profile:go-quality:
        test_packages: ["./pkg/..."]
      verification-profile:architecture:
        architecture_command: ["echo a >> runs"]
  b:
    inputs:
      verification-profile:go-quality:
        test_packages: ["./other/..."]`, modules);
  expect((await p.run("sync", "--yes")).code).toBe(0);
  const removed = await p.run("remove", "verification-profile:go-quality", "--yes");
  expect(removed.code, removed.stdout).toBe(0);
  const desired = await p.read(".railguard/project.yaml");
  expect(desired).not.toContain("go-quality");
  expect(desired).toContain("echo a >> runs");
  expect((await p.run("check")).code).toBe(0);
  expect((await p.run("verify")).code).toBe(0);
  expect(await p.read("a/runs")).toBe("a\na\n");
});

it("allows unrelated work in another module while rejecting unstaged input to a staged check", { tags: ["portable"] }, async () => {
  const p = await project(boundaries.replace("echo checked", "test ! -f ../b/notes.go && echo checked"), {
    ...modules, ".gitignore": "runs\n",
  });
  await p.git("add", ".");
  await p.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  await p.write("a/entry.go", "package a\n");
  await p.git("add", "a/entry.go");
  await p.write("b/notes.go", "package b\n");
  const check = () => p.run("check", "--staged");
  const ok = await check();
  expect(ok.code, ok.stdout).toBe(0);
  expect(JSON.parse(ok.stdout).results).toMatchObject([
    { unit: "a", status: "passed" }, { unit: "b", status: "skipped" },
  ]);
  await expect(p.read("a/runs")).rejects.toMatchObject({ code: "ENOENT" });
  await expect(p.read("b/runs")).rejects.toMatchObject({ code: "ENOENT" });
  await p.write("a/entry.go", "package different\n");
  expect((await check()).code).toBe(5);
  await p.git("add", "a/entry.go");
  await p.write("go.work", "go 1.26\n");
  expect((await check()).code).toBe(5);
  await expect(p.read("a/runs")).rejects.toMatchObject({ code: "ENOENT" });
  expect(await p.read("b/notes.go")).toBe("package b\n");
});

it("discovers staged modules from the index even when their worktree manifests disappear", async () => {
  const p = await project(boundaries.replace("echo checked >> runs", "test ! -f broken.go"), modules);
  await p.git("add", ".");
  await p.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  await p.write("b/broken.go", "package b\n");
  await p.git("add", "b/broken.go");
  const check = () => p.run("check", "--staged");
  expect((await check()).code).toBe(8);
  await unlink(join(p.root, "b/go.mod"));
  const missing = await check();
  expect.soft(missing.code, missing.stdout).toBe(5);
  expect.soft(missing.stdout).toContain("working tree differs from the index");
  await p.write("b/go.mod", "invalid\n");
  const invalid = await check();
  expect.soft(invalid.code, invalid.stdout).toBe(5);
  await p.git("restore", "b/go.mod");
  expect((await check()).code).toBe(8);
});

it.each(["first", "later"])("discovers only staged manifests for the %s commit", { tags: ["portable"] }, async (commit) => {
  const p = await project(boundaries.replace("echo checked >> runs", "true"), {
    "a/go.mod": "module example.org/a\n", "b/Cargo.toml": "", "b/src/lib.rs": "pub fn run() {}\n",
  });
  await p.git("add", ".railguard", "a/go.mod");
  if (commit === "later") {
    await p.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  }
  await p.write("a/entry.go", "package a\n");
  await p.git("add", "a/entry.go", "b/src/lib.rs");
  await p.git("add", "-N", "b/Cargo.toml");
  const check = () => p.run("check", "--staged", "--git-hook", "pre-commit");
  const pending = await check();
  expect(pending.code, pending.stdout).toBe(0);
  expect(JSON.parse(pending.stdout).results).toMatchObject([{ unit: "a", status: "passed" }]);

  await p.git("add", "b/Cargo.toml");
  const staged = await check();
  expect(staged.code, staged.stdout).toBe(0);
  expect(JSON.parse(staged.stdout).results).toMatchObject([
    { unit: "a", status: "passed" }, { unit: "b", status: "passed" },
  ]);
});

it("blocks an outdated standalone script when a versioned project rule changes before sync", async () => {
  const p = await project(boundaries, modules);
  expect((await p.run("sync", "--yes")).code).toBe(0);
  await p.ci();
  const path = ".railguard/project.yaml";
  const policy = await p.read(path);
  await p.write(path, policy.replace("echo checked >> runs", "false"));
  expect((await p.run("verify")).code).toBe(5);
  await expect(p.ci()).rejects.toMatchObject({ code: 4, stderr: expect.stringContaining("railguard sync") });
  expect(await p.read("a/runs")).toBe("checked\n");
  expect((await p.run("sync", "--yes")).code).toBe(0);
  await expect(p.ci()).rejects.toMatchObject({ code: 1 });
  expect((await p.run("verify")).code).toBe(8);
});

it("checks a commit once without blocking on unrelated edits to previously committed work", async () => {
  const p = await project(boundaries, { ...modules, ".gitignore": "runs\n" });
  const commit = () => p.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture");
  await p.git("add", ".");
  const hook = () => p.run("check", "--staged", "--git-hook", "pre-commit");
  expect((await hook()).code).toBe(0);
  await commit();
  await p.git("switch", "-qc", "topic");
  await p.write("b/earlier.go", "package b\n");
  await p.git("add", "b/earlier.go");
  await commit();
  await p.write("b/earlier.go", "package pending\n");
  await p.write("a/next.go", "package a\n");
  await p.git("add", "a/next.go");
  const next = await hook();
  expect(next.code, next.stdout).toBe(0);
  expect(JSON.parse(next.stdout).base_ref).toBe("HEAD");
  expect(JSON.parse(next.stdout).results).toMatchObject([
    { unit: "a", status: "passed" }, { unit: "b", status: "skipped" },
  ]);
  expect(await p.read("a/runs")).toBe("checked\n");
  expect(await p.read("b/runs")).toBe("checked\n");
  expect((await p.run("check", "--staged")).code).toBe(5);
});

it("checks affected consumers against the commit even when they have their own pending edits", async () => {
  const p = await project(boundaries + `
projects:
  other:
    inputs:
      verification-profile:architecture:
        architecture_command: ["grep -q compatible ../app.go && grep -q original local.go"]`, {
    "go.mod": "module example.org/root\n",
    "app.go": "package app\n",
    "other/go.mod": "module example.org/other\n",
    "other/local.go": "package original\n",
  });
  await p.git("add", ".");
  await p.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  await p.write("other/local.go", "package pending\n");
  const check = async (name: string) => {
    await p.write("app.go", `package ${name}\n`);
    await p.git("add", "app.go");
    return p.run("check", "--staged", "--git-hook", "pre-commit");
  };
  const broken = await check("broken");
  expect.soft(broken.code, broken.stdout).toBe(8);
  expect.soft(JSON.parse(broken.stdout).results).toContainEqual(expect.objectContaining({ unit: "other", status: "failed" }));
  const fixed = await check("compatible");
  expect.soft(fixed.code, fixed.stdout).toBe(0);
  expect.soft(JSON.parse(fixed.stdout).results).toContainEqual(expect.objectContaining({ unit: "other", status: "passed" }));
  expect(await p.read("other/local.go")).toBe("package pending\n");
  expect((await p.git("show", ":other/local.go")).stdout).toBe("package original\n");
});

it("runs native checks against the index across Go modules without disturbing pending dependency edits", async () => {
  const p = await project("  - ref: verification-profile:go-quality", {
    "app/go.mod": "module example.org/app\n\ngo 1.26\n\nrequire example.org/common v0.0.0\n\nreplace example.org/common => ../common\n",
    "common/go.mod": "module example.org/common\n\ngo 1.26\n",
    "common/value.go": "package common\n\nconst Value = 1\n",
  });
  await p.git("add", ".");
  await p.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  const test = (expected: number) => `package app

import (
	"example.org/common"
	"testing"
)

func TestRead(t *testing.T) {
	if common.Value != ${expected} {
		t.Fatal(common.Value)
	}
}
`;
  await p.write("app/read_test.go", test(2));
  await p.git("add", "app/read_test.go");
  await p.write("common/value.go", "package common\n\nconst Value = 2\n");
  const check = () => p.run("check", "--staged", "--git-hook", "pre-commit");
  const invalid = await check();
  expect.soft(invalid.code, invalid.stdout).toBe(8);
  expect.soft(invalid.stdout).toContain("TestRead");
  await p.write("app/read_test.go", test(1));
  await p.git("add", "app/read_test.go");
  const valid = await check();
  expect.soft(valid.code, valid.stdout).toBe(0);
  expect(await p.read("common/value.go")).toContain("Value = 2");
  expect((await p.git("show", ":common/value.go")).stdout).toContain("Value = 1");
}, 60_000);

it("checks every affected Go module when only go.work changes, including omitted modules", async () => {
  const workspace = "go 1.26\n\nuse (\n\t.\n\t./svc\n)\n";
  const p = await project("  - ref: verification-profile:go-quality", {
    "go.work": workspace,
    "go.mod": "module example.org/root\n\ngo 1.26\n",
    "app.go": "package app\n",
    "svc/go.mod": "module example.org/svc\n\ngo 1.26\n",
    "svc/svc.go": "package svc\n",
  });
  await p.git("add", ".");
  await p.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  const check = async (contents: string) => {
    await p.write("go.work", contents);
    await p.git("add", "go.work");
    return p.run("check", "--staged", "--git-hook", "pre-commit");
  };
  for (const invalid of [workspace.replace("./svc", "./missing"), workspace.replace("\t./svc\n", "")]) {
    const result = await check(invalid);
    expect.soft(result.code, result.stdout).not.toBe(0);
    expect.soft(result.stdout).toContain("go.work");
  }
  const fixed = await check(workspace + "\n");
  expect(fixed.code, fixed.stdout).toBe(0);
  const checks = JSON.parse(fixed.stdout).results;
  for (const unit of [".", "svc"]) {
    for (const check of ["vet", "test"]) {
      expect.soft(checks).toContainEqual(expect.objectContaining({ unit, check, status: "passed" }));
    }
  }
  // If the workspace was already broken, a change to a single package must still
  // report Go's package error, even when "go list -e" itself exits successfully.
  await p.write("go.work", "go 1.26\n\nuse .\n");
  await p.git("add", "go.work");
  await p.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "exclude svc");
  await p.write("svc/svc.go", "package svc\n\nconst Answer = 42\n");
  const excluded = await p.run("check");
  expect.soft(excluded.code, excluded.stdout).not.toBe(0);
  expect.soft(excluded.stdout).toContain("go list");
  expect.soft(excluded.stdout).toContain("example.org");
}, 60_000);

it("never mistakes failed Go package discovery for an empty change", async () => {
  const manifest = "module example.org/payments\n\ngo 1.26\n";
  const p = await project("  - ref: verification-profile:go-quality", {
    "go.mod": manifest, "price.go": "package payments\n",
  });
  await p.git("add", ".");
  await p.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  await p.write("go.mod", manifest + "\ninvalid configuration\n");
  for (const source of ["package payments\n", "package payments\n\nconst Total = 5\n"]) {
    await p.write("price.go", source);
    const result = await p.run("check");
    expect.soft(result.code, result.stdout).not.toBe(0);
    expect.soft(result.stdout).toContain("go list");
    expect.soft(result.stdout).toContain("go.mod");
  }
  await p.write("go.mod", manifest);
  const recovered = await p.run("check");
  expect(recovered.code, recovered.stdout).toBe(0);
  expect(JSON.parse(recovered.stdout).results).toContainEqual(expect.objectContaining({ check: "test", status: "passed" }));
}, 60_000);

it("checks Go packages and the service suite when the only change is a deletion", async () => {
  const p = await project(`  - ref: verification-profile:go-quality
  - ref: verification-profile:go-e2e
    inputs:
      packages: ["./acceptance/..."]`, {
    "go.mod": "module example.org/payments\n\ngo 1.26\n",
    "price.go": "package payments\n\nconst Price = 10\n",
    "order.go": "package payments\n\nconst Total = Price\n",
    "acceptance/price_test.go": '//go:build e2e\n\npackage acceptance\n\nimport "testing"\n\nfunc TestPayment(t *testing.T) {}\n',
  });
  await p.git("add", ".");
  await p.git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base");
  await unlink(join(p.root, "price.go"));
  const result = await p.run("verify", "--changed");
  expect.soft(result.code, result.stdout).toBe(8);
  const checks = JSON.parse(result.stdout).results;
  expect.soft(checks).toContainEqual(expect.objectContaining({ check: "test", status: "failed" }));
  expect.soft(checks).toContainEqual(expect.objectContaining({ check: "e2e", status: "passed" }));
}, 60_000);
