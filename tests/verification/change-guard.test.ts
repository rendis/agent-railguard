import { execFile } from "node:child_process";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { NodeChangeSetReader } from "../../src/adapters/platform/git/node-change-set-reader.js";
import { NodeProcessRunner } from "../../src/adapters/platform/process/node-process-runner.js";
import { ChangeCheckProvider } from "../../src/adapters/verification/change-check-provider.js";
import { globToRegExp } from "../../src/domain/verification/change-guard.js";
import type { CheckRequest } from "../../src/domain/verification/checks.js";
import { createTempRepository } from "../helpers/temp-repository.js";

const execute = promisify(execFile);
const process = new NodeProcessRunner();
const changeSets = new NodeChangeSetReader(process);
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("change guard rules", () => {
  it("guards either direction of a staged type change without flagging ordinary edits", { tags: ["portable"] }, async () => {
    const { root, git } = await repository({ "a.test.ts": "target", "b.test.ts": "target", "c.test.ts": "target" });
    const blob = (await git("rev-parse", "HEAD:a.test.ts")).stdout.trim();
    await git("update-index", "--cacheinfo", "120000", blob, "a.test.ts");
    await git("commit", "-qm", "track a test link");
    await git("update-index", "--cacheinfo", "100644", blob, "a.test.ts");
    await git("update-index", "--cacheinfo", "120000", blob, "b.test.ts");
    await writeFile(join(root, "c.test.ts"), "edited");
    await git("add", "c.test.ts");
    const staged = await request(root, { finding_policy: ["test-deleted=block"] }, true);
    expect(await provider().run("change-integrity", staged)).toMatchObject({
      status: "failed", details: [expect.stringContaining("a.test.ts"), expect.stringContaining("b.test.ts")],
    });
  });

  it("uses the same explicit test paths for deletion and size", async () => {
    const { root, git } = await repository({ "specs/flow.txt": "flow", "main/UNIT.java": "class UNIT {}" });
    await git("rm", "-q", "specs/flow.txt", "main/UNIT.java");
    await mkdir(join(root, "specs"), { recursive: true });
    await writeFile(join(root, "specs/new.txt"), "a\nb\nc\n");
    await writeFile(join(root, "main.test.ts"), "a\nb\n");
    const scope = await request(root, {
      test_paths: ["specs/**"], max_changed_lines: ["1"], finding_policy: ["test-deleted=block", "change-size=block"],
    });
    expect((await provider().run("change-integrity", scope)).details).toEqual(["specs/flow.txt: test file deleted (test-deleted)"]);
    expect(await provider().run("change-size", scope)).toMatchObject({
      status: "failed", details: ["main.test.ts: 2", expect.any(String)],
    });
  });

  it("matches globs by segment, across segments and by file name at any depth", () => {
    expect(globToRegExp("*.lock").test("web/yarn.lock")).toBe(true);
    expect(globToRegExp(".golangci.*").test(".golangci.yml")).toBe(true);
    expect(globToRegExp("vendor/**").test("vendor/a/b.go")).toBe(true);
    expect(globToRegExp("vendor/**").test("internal/vendor/a.go")).toBe(false);
    expect(globToRegExp("**/testdata/**").test("testdata/x.json")).toBe(true);
    expect(globToRegExp("docs/*.md").test("docs/a/b.md")).toBe(false);
  });

  it("allows initial Railguard files only and protects them once installed", async () => {
    const { root, git } = await repository({ "a.go": "package a\n" });
    const inputs = { protected_paths: [".railguard/project.yaml", ".railguard/hooks/**", ".railguard/verify.sh", ".golangci.*"] };
    const files = [".railguard/project.yaml", ".railguard/hooks/pre-commit", ".railguard/hooks/pre-push", ".railguard/verify.sh"];
    await mkdir(join(root, ".railguard/hooks"), { recursive: true });
    await writeFile(join(root, files[0]!), "schema: railguard/project/v1\nselections: []\n");
    for (const file of files.slice(1)) await writeFile(join(root, file), "#!/bin/sh\nexit 0\n");
    await git("add", ".railguard");
    for (const staged of [true, false]) {
      expect((await provider().run("change-integrity", await request(root, inputs, staged))).status).toBe("passed");
    }
    await writeFile(join(root, ".golangci.yml"), "version: '2'\n");
    await writeFile(join(root, ".railguard/hooks/other"), "custom\n");
    expect((await provider().run("change-integrity", await request(root, inputs))).details).toEqual([
      ".golangci.yml: protected path changed (protected-config)",
      ".railguard/hooks/other: protected path changed (protected-config)",
    ]);
    await git("commit", "-qm", "adopt");
    for (const file of files) await writeFile(join(root, file), "changed\n");
    await git("add", ...files);
    const result = await provider().run("change-integrity", await request(root, inputs, true));
    expect(result.status).toBe("failed");
    expect(result.details).toHaveLength(files.length);
  });

  it("keeps a pre-existing script protected during first adoption", async () => {
    const { root } = await repository({ ".railguard/verify.sh": "old\n" });
    await writeFile(join(root, ".railguard/project.yaml"), "schema: railguard/project/v1\n");
    await writeFile(join(root, ".railguard/verify.sh"), "changed\n");
    const scope = await request(root, { protected_paths: [".railguard/**"] });
    expect((await provider().run("change-integrity", scope)).details).toEqual([
      ".railguard/verify.sh: protected path changed (protected-config)",
    ]);
  });

  it("reports protected additions, modifications, deletions, mode changes and both ends of moves", async () => {
    const { root, git } = await repository({
      "vitest.config.ts": "export default { coverage: 80 }",
      "gone.yml": "obsolete", "mode.yml": "settings", "from.yml": "move",
    });
    await git("mv", "from.yml", "to.yml");
    await git("rm", "-q", "gone.yml");
    await git("add", "--chmod=+x", "mode.yml");
    await writeFile(join(root, "vitest.config.ts"), "export default { coverage: 90 }");
    await writeFile(join(root, "added.yml"), Buffer.from([0]));
    await git("add", "vitest.config.ts", "added.yml");
    const scope = await request(root, { protected_paths: ["*.yml", "vitest.config.*"] }, true);
    const result = await provider().run("change-integrity", scope);
    expect(result.status).toBe("failed");
    expect(result.details.map((message) => message.split(":")[0]).sort()).toEqual([
      "added.yml", "from.yml", "gone.yml", "mode.yml", "to.yml", "vitest.config.ts",
    ]);
  });

  it("retains only structural findings with blocking changes first", async () => {
    const { root, git } = await repository({
      "a_test.go": "package a", "tests/b.rs": "fn sample() {}", "c.test.ts": "test('a', f)",
    });
    await git("mv", "tests/b.rs", "tests/new.rs");
    await rm(join(root, "a_test.go"));
    await symlink("c.test.ts", join(root, "a_test.go"));
    await writeFile(join(root, "c.test.ts"), "// eslint-disable\ntest(");
    await writeFile(join(root, ".golangci.yml"), "version: '2'");
    const result = await provider().run("change-integrity", await request(root));
    expect(result.status).toBe("failed");
    expect(result.details).toEqual([
      ".golangci.yml: protected path changed (protected-config)",
      "Warning: a_test.go: test file deleted (test-deleted)",
      "Warning: tests/b.rs: test file deleted (test-deleted)",
    ]);
    const policy = ["protected-config=off", "test-deleted=block"];
    const blocked = await provider().run("change-integrity", await request(root, { finding_policy: policy }));
    expect(blocked.status).toBe("failed");
    expect(blocked.details).toHaveLength(2);
  });

  it("warns without failing and rejects ambiguous or obsolete policies", async () => {
    const { root } = await repository({ "a.spec.ts": "" });
    await rm(join(root, "a.spec.ts"));
    expect(await provider().run("change-integrity", await request(root))).toMatchObject({
      status: "passed", details: [expect.stringContaining("Warning: a.spec.ts")],
    });
    for (const policy of [["test-deleted=off", "test-deleted=warn"], ["test-removed=block"], ["test-deleted=justify"]]) {
      expect((await provider().run("change-integrity", await request(root, { finding_policy: policy }))).status).toBe("unavailable");
    }
  });

  it("discounts exact moves only for size, and counts the whole destination after edits", async () => {
    const { root, git } = await repository({ "a.go": "package a\nx\ny\nz\n" });
    await git("mv", "a.go", "b.go");
    const inputs = { max_changed_lines: ["1"], protected_paths: ["b.go"] };
    const exact = await request(root, inputs);
    const staged = await request(root, inputs, true);
    expect((await provider().run("change-size", staged)).summary).toBe("0 changed line(s) outside tests, within 1");
    expect((await provider().run("change-size", exact)).status).toBe("passed");
    expect((await provider().run("change-integrity", exact)).status).toBe("failed");
    await writeFile(join(root, "b.go"), "package b\nx\ny\nz\n");
    expect((await provider().run("change-size", await request(root, inputs))).details[0]).toBe("b.go: 4");
  });

  it("counts only additions when Git omits the text patch", async () => {
    const original = "old\n".repeat(3);
    const { root, git } = await repository({ "example.txt": original });
    const inputs = { max_changed_lines: ["1"], finding_policy: ["change-size=block"] };
    await git("config", "core.bigFileThreshold", "10");
    await writeFile(join(root, "example.txt"), original + "one\n");
    await git("add", "example.txt");
    await writeFile(join(root, "example.txt"), original + "one\ntwo\n");

    const scope = await request(root, inputs, true);
    const staged = await provider().run("change-size", scope);
    expect.soft(staged).toMatchObject({ status: "passed", summary: expect.stringContaining("1 changed line") });
    const working = await provider().run("change-size", await request(root, inputs));
    expect(working).toMatchObject({ status: "failed", details: ["example.txt: 2", expect.any(String)] });

    await git("commit", "-qm", "one added line");
    const changes = await changeSets.read(root, "HEAD~1", { push: true });
    expect(await provider().run("change-size", { ...scope, changes })).toEqual(staged);
  });

  it("counts additions in text marked -diff and ignores binary changes", async () => {
    const { root, git } = await repository({ ".gitattributes": "opaque -diff\n", opaque: "old\n", image: "a\0" });
    await writeFile(join(root, "opaque"), "old\nnew\n");
    await writeFile(join(root, "image"), "b\0\nnew\n");
    await git("add", ".");
    const scope = await request(root, { max_changed_lines: ["1"] }, true);
    expect((await provider().run("change-size", scope)).summary).toBe("1 changed line(s) outside tests, within 1");
  });

  it("never treats missing size evidence as a warning", async () => {
    const { root } = await repository({ "a.go": "package a" });
    await writeFile(join(root, "b.go"), "a\nb");
    const scope = await request(root, { max_changed_lines: ["1"] });
    expect(await provider().run("change-size", scope)).toMatchObject({ status: "passed", summary: expect.stringContaining("Warning:") });
    await rm(join(root, "b.go"));
    expect((await provider().run("change-size", scope)).status).toBe("unavailable");
  });

  it("limits changed lines outside tests and excluded paths", async () => {
    const { root, git } = await repository({ "a.go": "package a\n" });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "b.go"), "x\n".repeat(5));
    await writeFile(join(root, "b_test.go"), "x\n".repeat(50));
    await writeFile(join(root, "go.sum"), "x\n".repeat(50));

    const within = await provider().run("change-size", await request(root, { max_changed_lines: ["5"] }));
    const over = await provider().run("change-size", await request(root, { max_changed_lines: ["4"], finding_policy: ["change-size=block"] }));

    expect(within.status).toBe("passed");
    expect(over).toMatchObject({ status: "failed", details: ["b.go: 5", expect.stringContaining("Split the change")] });
  });

  it("leaves data files out of the size by default and counts them when the project opts back in", async () => {
    const { root, git } = await repository({ "a.go": "package a\n" });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "b.go"), "x\n".repeat(3));
    await mkdir(join(root, "training"));
    await writeFile(join(root, "training", "phrases.jsonl"), "{}\n".repeat(50));
    await writeFile(join(root, "training", "labels.csv"), "a,b\n".repeat(50));
    const data = ["*.jsonl", "*.csv", "*.tsv", "*.parquet"];

    const excluded = await provider().run("change-size", await request(root, { max_changed_lines: ["5"], size_excluded_data: data }));
    const counted = await provider().run("change-size", await request(root, { max_changed_lines: ["5"], size_excluded_data: ["none"], finding_policy: ["change-size=block"] }));

    expect(excluded).toMatchObject({ status: "passed", summary: "3 changed line(s) outside tests, within 5" });
    expect(counted).toMatchObject({ status: "failed", details: ["training/labels.csv: 50", "training/phrases.jsonl: 50", "b.go: 3", expect.any(String)] });
  });

  it("counts every new text file however large and skips only binary files", async () => {
    const { root, git } = await repository({ "a.go": "package a\n" });
    await git("checkout", "-q", "-b", "feature");
    await writeFile(join(root, "large.go"), `${"x".repeat(1023)}\n`.repeat(3 * 1024));
    await writeFile(join(root, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x0a]));
    await writeFile(join(root, "late-nul.go"), `package a\n${"// padding\n".repeat(1000)}\0\n`);

    const outcome = await provider().run("change-size", await request(root, { max_changed_lines: ["400"], finding_policy: ["change-size=block"] }));

    expect(outcome).toMatchObject({ status: "failed", details: ["large.go: 3072", "late-nul.go: 1002", expect.any(String)] });
  });

});

function provider(): ChangeCheckProvider {
  return new ChangeCheckProvider(changeSets);
}

async function request(
  root: string,
  inputs: Record<string, readonly string[]> = {},
  staged = false,
): Promise<CheckRequest> {
  return {
    repositoryRoot: root,
    unitRoot: ".",
    params: {},
    inputs: {
      protected_paths: [".golangci.*"], size_excluded_paths: ["go.sum"],
      test_paths: ["*_test.go", "**/tests/**/*.rs", "*.spec.ts", "*.test.ts"], ...inputs,
    },
    changes: await changeSets.read(root, undefined, { staged }),
  };
}

async function repository(files: Record<string, string>) {
  const temporary = await createTempRepository(files);
  cleanups.push(temporary.cleanup);
  const root = await realpath(temporary.root);
  const git = (...args: string[]) => execute("git", ["-C", root, ...args]);
  await git("init", "-q", "-b", "main");
  await git("-c", "user.email=a@b", "-c", "user.name=t", "add", ".");
  await git("-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "base");
  await git("config", "user.email", "a@b");
  await git("config", "user.name", "t");
  return { root, git };
}
