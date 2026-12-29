import { execFile } from "node:child_process";
import { chmod, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { NodeChangeSetReader } from "../../src/adapters/platform/git/node-change-set-reader.js";
import { NodeProcessRunner } from "../../src/adapters/platform/process/node-process-runner.js";
import { changedFilesInUnit, inheritsChange, AddedLines, parseUnifiedDiff } from "../../src/domain/verification/checks.js";
import { createTempRepository } from "../helpers/temp-repository.js";

const execute = promisify(execFile);
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("parseUnifiedDiff", () => {
  it("collects added lines per new-side file and reports deletions", () => {
    const parsed = parseUnifiedDiff([
      "diff --git a/src/a.go b/src/a.go",
      "--- a/src/a.go",
      "+++ b/src/a.go",
      "@@ -3,0 +4,2 @@ func A() {",
      "+  one",
      "+  two",
      "@@ -10 +12 @@",
      "-old",
      "+new",
      "@@ -20,3 +23,0 @@",
      "diff --git a/gone.go b/gone.go",
      "--- a/gone.go",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "",
    ].join("\n"));

    expect([...(parsed.files.get("src/a.go") ?? [])]).toEqual([4, 5, 12]);
    expect(parsed.deleted).toEqual(["gone.go"]);
  });
});

describe("NodeChangeSetReader", () => {
  it("limits the proposed commit to HEAD and keeps an explicit comparison branch available", async () => {
    const root = await repository({ "a.go": "package a\n", "b.go": "package b\n" });
    await git(root, "switch", "-qc", "topic");
    await writeFile(join(root, "b.go"), "package previous\n");
    await git(root, "commit", "-qam", "previous change");
    await writeFile(join(root, "a.go"), "package next\n");
    await git(root, "add", "a.go");
    const reader = new NodeChangeSetReader(new NodeProcessRunner());
    const next = await reader.read(root, "HEAD", { staged: true });
    expect([...next.files.keys()]).toEqual(["a.go"]);
    expect(next.base).toBe(next.head);
    const branch = await reader.read(root, "main", { staged: true });
    expect([...branch.files.keys()]).toEqual(["a.go", "b.go"]);
  });

  it("keeps the destination's own tree and policy on a divergent push", async () => {
    const root = await repository({ "common.ts": "unchanged\n" });
    await git(root, "checkout", "-qb", "remote");
    await mkdir(join(root, ".railguard"));
    await writeFile(join(root, ".railguard/project.yaml"), "remote policy\n");
    await git(root, "add", ".");
    await git(root, "commit", "-qm", "remote policy");
    const previous = (await execute("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
    await git(root, "checkout", "-q", "main");
    await writeFile(join(root, "new.ts"), "local\n");
    await git(root, "add", ".");
    await git(root, "commit", "-qm", "replacement");
    const reader = new NodeChangeSetReader(new NodeProcessRunner());
    const changes = await reader.read(root, previous, { push: true });

    expect(changes.base).toBe(previous);
    expect(changes.deleted).toEqual([".railguard/project.yaml"]);
    expect([...changes.files.keys()]).toEqual(["new.ts"]);
    expect(await reader.show(root, changes.base!, ".railguard/project.yaml")).toBe("remote policy\n");
    expect((await reader.read(root, previous)).deleted).toEqual([]);
    await expect(reader.read(root, "1".repeat(40), { push: true })).rejects.toThrow(/fetch/i);
  });

  it("distinguishes a first push from an unborn repository and lists only committed paths", async () => {
    const root = await repository({ "nested/a.ts": "one\n" });
    await writeFile(join(root, "local.ts"), "untracked\n");
    const head = (await execute("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
    const reader = new NodeChangeSetReader(new NodeProcessRunner());
    const changes = await reader.read(root, "0".repeat(head.length), { push: true });

    expect(changes).toMatchObject({ base: null, head, push: true });
    expect([...changes.files]).toEqual([["nested/a.ts", "all"]]);
    await expect(reader.read(root, "0".repeat(head.length))).rejects.toThrow();
  });

  it("judges a branch by everything it changed since the default branch, including untracked files", async () => {
    const root = await repository({ "a.go": "package a\n\nfunc A() {}\n", "keep.txt": "keep\n" });
    await git(root, "checkout", "-q", "-b", "feature");
    await writeFile(join(root, "a.go"), "package a\n\nfunc A() {}\n\nfunc B() {}\n");
    await git(root, "commit", "-qam", "committed on the branch");
    await writeFile(join(root, "keep.txt"), "keep\nmore\n");
    await writeFile(join(root, "new.go"), "package a\n");
    await rm(join(root, "keep.txt"));
    await writeFile(join(root, "keep.txt"), "keep\nmore\n");

    const changes = await new NodeChangeSetReader(new NodeProcessRunner()).read(root);

    expect(changes.baseRef).toBe("main");
    expect(changes.base).toMatch(/^[0-9a-f]{40}$/);
    expect([...(changes.files.get("a.go") as ReadonlySet<number>)]).toEqual([4, 5]);
    expect([...(changes.files.get("keep.txt") as ReadonlySet<number>)]).toEqual([2]);
    expect(changes.files.get("new.go")).toBe("all");
  });

  it("reads only what is staged, with its content from the index, when staged", async () => {
    const root = await repository({ "a.go": "package a\n", "b.go": "package a\n" });
    await git(root, "checkout", "-q", "-b", "feature");
    await writeFile(join(root, "a.go"), "package a\n\nvar staged = 1\n");
    await git(root, "add", "a.go");
    await writeFile(join(root, "a.go"), "package a\n\nvar staged = 1\n\nvar unstaged = 2\n");
    await writeFile(join(root, "b.go"), "package a\n\nvar unstaged = 3\n");
    await writeFile(join(root, "untracked.go"), "package a\n");
    const reader = new NodeChangeSetReader(new NodeProcessRunner());

    const changes = await reader.read(root, undefined, { staged: true });

    expect(changes.staged).toBe(true);
    expect([...changes.files.keys()]).toEqual(["a.go"]);
    expect([...(changes.files.get("a.go") as ReadonlySet<number>)]).toEqual([2, 3]);
    expect((await reader.content(root, "a.go", true))?.toString("utf8")).toBe("package a\n\nvar staged = 1\n");
    expect(await reader.content(root, "untracked.go", true)).toBeNull();
    expect((await reader.read(root)).files.has("untracked.go")).toBe(true);
  });

  it("keeps later hunks, files and revision text past the process output limit", async () => {
    const root = await repository({ "a.txt": "first\nkeep\nlast\n", "z.txt": "old\n" });
    const text = `${"a".repeat(9 * 1024 * 1024)}\nkeep\nchanged\n`;
    await writeFile(join(root, "a.txt"), text);
    await writeFile(join(root, "z.txt"), "new\n");
    await git(root, "add", "-A");
    const reader = new NodeChangeSetReader(new NodeProcessRunner());

    const changes = await reader.read(root, undefined, { staged: true });

    expect(changes.files.get("a.txt")).toEqual(new Set([1, 3]));
    expect(changes.files.get("z.txt")).toEqual(new Set([1]));
    await git(root, "commit", "-qm", "large change");
    expect((await reader.show(root, "HEAD", "a.txt"))?.length).toBe(text.length);
    expect(await reader.show(root, "HEAD", "absent.txt")).toBeNull();
  });

  it("keeps changed and deleted paths when Git treats large text as binary", async () => {
    const text = "item\n".repeat(8192);
    const root = await repository({ "data file.txt": text, "deleted.txt": text });
    await git(root, "config", "core.bigFileThreshold", "1024");
    await writeFile(join(root, "data file.txt"), text + "new\n");
    await rm(join(root, "deleted.txt"));
    await git(root, "add", "-A");
    const changes = await new NodeChangeSetReader(new NodeProcessRunner()).read(root, undefined, { staged: true });
    expect(changes.files.get("data file.txt")).toBe("all");
    expect(changes.deleted).toEqual(["deleted.txt"]);
  });

  it("distinguishes pure mode changes from mode changes with unpatched text", async () => {
    const root = await repository({ "mode": "keep\n", "opaque": "old\n", ".gitattributes": "opaque -diff\n" });
    await git(root, "config", "core.filemode", "true");
    await writeFile(join(root, "opaque"), "new\n");
    await chmod(join(root, "mode"), 0o755);
    await chmod(join(root, "opaque"), 0o755);
    await git(root, "add", "-A");
    for (const staged of [false, true]) {
      const changes = await new NodeChangeSetReader(new NodeProcessRunner()).read(root, undefined, { staged });
      expect(changes.files.get("mode")).toEqual(new Set());
      expect(changes.files.get("opaque")).toBe("all");
    }
  });

  it("keeps literal paths through quoting, custom Git prefixes and renames", async () => {
    const old = "a\told.go";
    const path = "new\nfile.go";
    const edited = "á\u0007\u0001\\a.go";
    const root = await repository({ [old]: "move", [edited]: "first\n" });
    await git(root, "config", "diff.noprefix", "true");
    await git(root, "mv", old, path);
    await writeFile(join(root, edited), "first\nsecond\n");
    const changes = await new NodeChangeSetReader(new NodeProcessRunner()).read(root);
    expect(changes.files.get(edited)).toEqual(new Set([2]));
    expect(changes.renamed?.get(path)).toBe(old);
    expect(changes.deleted).toEqual([old]);
  });

  it("retains special entries and never follows a symlink for its contents", async () => {
    const root = await repository({ "test_a.py": "test", "target": "private", "unit_test.go": "package unit" });
    await rm(join(root, "test_a.py"));
    await symlink("target", join(root, "test_a.py"));
    await git(root, "add", "test_a.py");
    const { stdout } = await execute("git", ["rev-parse", "HEAD"], { cwd: root });
    await git(root, "update-index", "--cacheinfo", "160000", stdout.trim(), "unit_test.go");
    const reader = new NodeChangeSetReader(new NodeProcessRunner());
    const changes = await reader.read(root, undefined, { staged: true });
    expect(changes.deleted).toEqual(["test_a.py", "unit_test.go"]);
    expect(changes.files.get("test_a.py")).toEqual(new Set());
    expect(changes.files.get("unit_test.go")).toEqual(new Set());
    for (const staged of [false, true]) expect((await reader.content(root, "test_a.py", staged))?.toString()).toBe("target");
  });

  it("reads a 95 MiB staged blob through its last byte even after a working tree edit", async () => {
    const root = await repository({ "data.txt": "initial\n" });
    const size = 95 * 1024 * 1024;
    const data = Buffer.alloc(size, "a");
    data.write("end", size - 3);
    await writeFile(join(root, "data.txt"), data);
    await git(root, "add", "data.txt");
    await writeFile(join(root, "data.txt"), "unstaged\n");

    const content = await new NodeChangeSetReader(new NodeProcessRunner()).content(root, "data.txt", true);

    expect(content?.length).toBe(size);
    expect(content?.subarray(-3).toString()).toBe("end");
  });

  it("rejects an unreadable staged blob instead of treating it as an absent file", async () => {
    const root = await repository({ "data.txt": "initial\n" });
    await git(root, "update-index", "--cacheinfo", "100644", "1".repeat(40), "data.txt");
    const reader = new NodeChangeSetReader(new NodeProcessRunner());

    await expect(reader.content(root, "data.txt", true)).rejects.toThrow(/cat-file/);
  });

  it("keeps the branch changes when the staged tree equals HEAD", async () => {
    const root = await repository({ "src/a.go": "package a\n", "src/a_test.go": "package a\n" });
    await git(root, "checkout", "-q", "-b", "feature");
    await writeFile(join(root, "src/a.go"), "package a\n\nvar committed = 1\n");
    await git(root, "commit", "-qam", "committed on the branch");
    // Moved in the working tree and not staged: the index still lists the old paths.
    await git(root, "mv", "src", "internal");
    await git(root, "reset", "-q");

    const changes = await new NodeChangeSetReader(new NodeProcessRunner()).read(root, undefined, { staged: true });

    expect(changes.staged).toBe(true);
    expect([...changes.files.keys()]).toEqual(["src/a.go"]);
    expect(changes.deleted).toEqual([]);
  });

  it("records only exact moves and keeps all lines visible at the destination", async () => {
    const body = Array.from({ length: 20 }, (_, index) => `func F${index}() {}\n`).join("");
    const root = await repository({ "old/a.go": `package a\n\n${body}` });
    await mkdir(join(root, "core"), { recursive: true });
    await git(root, "mv", "old/a.go", "core/a.go");
    const exact = await new NodeChangeSetReader(new NodeProcessRunner()).read(root);
    expect(exact.files.get("core/a.go")).toBe("all");
    expect(exact.renamed?.get("core/a.go")).toBe("old/a.go");
    await writeFile(join(root, "core/a.go"), `package core\n\n${body}`);

    const changes = await new NodeChangeSetReader(new NodeProcessRunner()).read(root);

    expect(changes.deleted).toEqual(["old/a.go"]);
    expect(changes.files.get("core/a.go")).toHaveLength(22);
    expect(changes.renamed).toBeUndefined();
  });

  it("uses only uncommitted work when HEAD is the default branch", async () => {
    const root = await repository({ "a.go": "package a\n" });
    await writeFile(join(root, "a.go"), "package a\n\nvar x = 1\n");

    const changes = await new NodeChangeSetReader(new NodeProcessRunner()).read(root);

    expect([...changes.files.keys()]).toEqual(["a.go"]);
  });

  it("treats every file as changed when the repository has no commit", async () => {
    const created = await createTempRepository({ "svc/main.go": "package main\n" });
    cleanups.push(created.cleanup);
    await git(created.root, "init", "-q", "-b", "main");

    const changes = await new NodeChangeSetReader(new NodeProcessRunner()).read(created.root);

    expect(changes.base).toBeNull();
    expect(changes.head).toBeNull();
    expect(changedFilesInUnit(changes, "svc").get("main.go")).toBe("all");
  });

  it("excludes intent-to-add from the first commit but includes a staged empty file", { tags: ["portable"] }, async () => {
    const config = "vitest.config.ts";
    const { root, cleanup } = await createTempRepository({ [config]: "", "src/app.ts": "export {};\n" });
    cleanups.push(cleanup);
    await git(root, "init", "-q", "-b", "main");
    await git(root, "add", "src/app.ts");
    await git(root, "add", "-N", config);
    const reader = new NodeChangeSetReader(new NodeProcessRunner());

    const proposed = await reader.read(root, "HEAD", { staged: true });
    expect([...proposed.files]).toEqual([["src/app.ts", "all"]]);
    expect((await reader.read(root)).files.has(config)).toBe(true);

    await git(root, "add", config);
    expect((await reader.read(root, "HEAD", { staged: true })).files.has(config)).toBe(true);
  });

  it("rejects an unreadable HEAD instead of assuming an initial commit", async () => {
    const root = await repository({ "a.go": "package a\n" });
    await writeFile(join(root, ".git/refs/heads/main"), "1".repeat(40) + "\n");
    await expect(new NodeChangeSetReader(new NodeProcessRunner()).read(root)).rejects.toThrow(/HEAD/);
  });

  it("rejects an unresolved staged conflict", async () => {
    const root = await repository({ "a.go": "package a\n" });
    await git(root, "switch", "-qc", "feature");
    await writeFile(join(root, "a.go"), "package feature\n");
    await git(root, "commit", "-qam", "feature");
    await git(root, "switch", "-q", "main");
    await writeFile(join(root, "a.go"), "package main\n");
    await git(root, "commit", "-qam", "main");
    await expect(git(root, "merge", "feature")).rejects.toThrow();
    await expect(new NodeChangeSetReader(new NodeProcessRunner()).read(root, undefined, { staged: true }))
      .rejects.toThrow(/unresolved Git change/);
  });

  it("rejects a change without a resolvable default branch instead of comparing HEAD with itself", async () => {
    const origin = await repository({ "a.go": "package a\n" });
    await git(origin, "checkout", "-q", "-b", "feature");
    await writeFile(join(origin, "a.go"), "package a\n\nvar x = 1\n");
    await git(origin, "commit", "-qam", "feature");
    const created = await createTempRepository({});
    cleanups.push(created.cleanup);
    await git(created.root, "init", "-q", "-b", "detached");
    await git(created.root, "fetch", "-q", "--depth", "1", `file://${origin}`, "feature");
    await git(created.root, "checkout", "-q", "--detach", "FETCH_HEAD");

    await expect(new NodeChangeSetReader(new NodeProcessRunner()).read(created.root))
      .rejects.toThrow(/No merge-base with the default branch.*--base/);
  });

  it("rejects an explicit base that does not exist", async () => {
    const root = await repository({ "a.go": "package a\n" });

    await expect(new NodeChangeSetReader(new NodeProcessRunner()).read(root, "missing-branch"))
      .rejects.toThrow(/missing-branch/);
  });
});

async function repository(files: Readonly<Record<string, string>>): Promise<string> {
  const created = await createTempRepository(files);
  cleanups.push(created.cleanup);
  await git(created.root, "init", "-q", "-b", "main");
  await git(created.root, "add", "-A");
  await git(created.root, "commit", "-qm", "base");
  return await realpath(created.root);
}

async function git(root: string, ...args: string[]): Promise<void> {
  await execute("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { cwd: root });
}

describe("added lines", () => {
  function addedLines(diff: string) {
    const added = new AddedLines();
    for (const line of diff.split("\n")) added.read(line);
    return added.files;
  }

  it("keeps the text of added lines by new-side line number, across hunks and quoted paths", () => {
    const diff = [
      "diff --git a/app.go b/app.go",
      "--- a/app.go",
      "+++ b/app.go",
      "@@ -2 +2 @@",
      "-old",
      "+new",
      "@@ -9,0 +10,2 @@",
      "+ten",
      "+eleven",
      "diff --git a/gone.go b/gone.go",
      "--- a/gone.go",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
      'diff --git "a/dir/with space.txt" "b/dir/with space.txt"',
      "--- /dev/null",
      '+++ "b/dir/with space.txt"',
      "@@ -0,0 +1 @@",
      "+hello",
      "\\ No newline at end of file",
    ].join("\n");

    expect(addedLines(diff)).toEqual(new Map([
      ["app.go", new Map([[2, "new"], [10, "ten"], [11, "eleven"]])],
      ["dir/with space.txt", new Map([[1, "hello"]])],
    ]));
  });

  it("reads lines that look like file headers inside a hunk as content", () => {
    const diff = [
      "diff --git a/counter.c b/counter.c",
      "--- a/counter.c",
      "+++ b/counter.c",
      "@@ -3,2 +3,3 @@",
      "--- old comment",
      "-- decrement",
      "+++ counter;",
      "++ total;",
      "+token = \"value\";",
    ].join("\n");

    expect(addedLines(diff)).toEqual(new Map([
      ["counter.c", new Map([[3, "++ counter;"], [4, "+ total;"], [5, "token = \"value\";"]])],
    ]));
  });
});

describe("inherited changes", () => {
  const changed = (...paths: string[]) => ({ base: "a".repeat(40), baseRef: "main", files: new Map(paths.map((path) => [path, "all" as const])), deleted: [], staged: false });

  it("inherits the files directly above a unit, and nothing else", () => {
    // A workspace at the repository root: its root files reach every package; CI and other code do not.
    expect(inheritsChange(changed("package.json"), "packages/a")).toBe(true);
    expect(inheritsChange(changed(".github/workflows/ci.yml"), "packages/a")).toBe(false);
    expect(inheritsChange(changed("services/api/main.go"), "packages/a")).toBe(false);
    expect(inheritsChange(changed("README.md"), "packages/a")).toBe(false);
    // A requirements file is read by the build; other text files are notes.
    expect(inheritsChange(changed("requirements-dev.txt"), "packages/a")).toBe(true);
    expect(inheritsChange(changed("notes.txt"), "packages/a")).toBe(false);
  });

  it("inherits what a build shares from above: its tool directories and the build files of the unit that holds it", () => {
    const java = { above: ["g", "g/app", "g/lib"], units: ["g", "g/app", "g/lib", "web"], languages: ["java"] };
    const rust = { above: [".", "crates/a"], units: [".", "crates/a"], languages: ["rust"] };

    // Directories the tool reads from above a module, with or without a unit there.
    expect(inheritsChange(changed("g/buildSrc/src/main/kotlin/Conventions.kt"), "g/app", java)).toBe(true);
    expect(inheritsChange(changed("g/.mvn/jvm.config"), "g/app", java)).toBe(true);
    expect(inheritsChange(changed(".cargo/config.toml"), "crates/a", rust)).toBe(true);
    // Build files of the build that holds the unit, however deep: a version catalog, a shared script.
    expect(inheritsChange(changed("g/gradle/libs.versions.toml"), "g/app", java)).toBe(true);
    expect(inheritsChange(changed("g/config/checkstyle.xml"), "g/app", java)).toBe(true);
    // Never its sources, another unit's files, hidden tooling or documentation.
    expect(inheritsChange(changed("g/src/main/java/Root.java"), "g/app", java)).toBe(false);
    expect(inheritsChange(changed("g/lib/extra/versions.toml"), "g/app", java)).toBe(false);
    expect(inheritsChange(changed("g/.idea/workspace.xml"), "g/app", java)).toBe(false);
    expect(inheritsChange(changed("g/docs/guide.md"), "g/app", java)).toBe(false);
    // Nor from a directory that holds no unit of the unit's language.
    expect(inheritsChange(changed("web/vite.config.json"), "g/app", java)).toBe(false);
    expect(inheritsChange(changed("scripts/release.sh"), "g/app", java)).toBe(false);
  });

  it("keeps the code of a tool, inside a hidden directory, apart from the root files of a repository that is no project of its language", () => {
    const skill = ".agents/skills/report/scripts";
    const alone = { above: [skill], units: [skill, "web"], languages: ["python"] };
    const held = { above: [".", skill], units: [".", skill], languages: ["python"] };

    expect(inheritsChange(changed("repositories.conf"), skill, alone)).toBe(false);
    expect(inheritsChange(changed(".gitleaksignore"), skill, alone)).toBe(false);
    // What is next to it inside the hidden directory still reaches it, deleted files too.
    expect(inheritsChange(changed(".agents/ruff.toml"), skill, alone)).toBe(true);
    expect(inheritsChange({ ...changed(), deleted: [".agents/skills/report/uv.lock"] }, skill, alone)).toBe(true);
    // So do the root files of a project of its language, and those of visible code without one.
    expect(inheritsChange(changed("uv.lock"), skill, held)).toBe(true);
    expect(inheritsChange(changed("ruff.toml"), "tools/report", { ...alone, above: ["tools/report"] })).toBe(true);
  });
});
