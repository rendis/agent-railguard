import { createServer } from "node:net";
import { execFile } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { portableHarnessAdapters } from "../../src/adapters/harness/portable-adapters.js";
import {
  NodeRepositoryInventory,
  inventoriedConfigurationPaths,
  loadGitIgnoreIndex,
} from "../../src/adapters/platform/repository-inventory/node-repository-inventory.js";
import type { ExecutableProbe } from "../../src/domain/harness/model.js";
import { relativePosixPath, sha256 } from "../../src/domain/shared/types.js";
import { createTempRepository } from "../helpers/temp-repository.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("NodeRepositoryInventory", () => {
  it("captures one canonical immutable snapshot and excludes governed directories", async () => {
    const repository = await createTempRepository({
      "go.mod": "module example.com/service\n\ngo 1.24\n",
      "internal/app.go": "package internal\n",
      ".agents/keep.md": "managed\n",
      ".git": "gitdir: /private/tmp/mirror.git/worktrees/fixture\n",
      "node_modules/package/index.js": "must not be inventoried\n",
    });
    cleanups.push(repository.cleanup);

    const inventory = new NodeRepositoryInventory();
    const snapshot = await inventory.snapshot(repository.root);
    const paths = snapshot.entries.map((entry) => entry.path);

    expect(paths).toEqual([
      relativePosixPath(".agents"),
      relativePosixPath(".agents/keep.md"),
      relativePosixPath("go.mod"),
      relativePosixPath("internal"),
      relativePosixPath("internal/app.go"),
    ]);
    expect(paths.some((path) => path.startsWith(".git"))).toBe(false);
    expect(paths.some((path) => path.startsWith("node_modules"))).toBe(false);

    const before = await snapshot.read(relativePosixPath("go.mod"), 1024);
    await writeFile(join(repository.root, "go.mod"), "module changed.example/service\n");
    const after = await snapshot.read(relativePosixPath("go.mod"), 1024);

    expect(after.bytes.toString()).toBe(before.bytes.toString());
    expect(after.digest).toBe(before.digest);
    await expect(snapshot.read(relativePosixPath("go.mod"), 4)).rejects.toThrow(
      "exceeds read limit",
    );
  });

  it("fingerprints large files in full and validates deferred reads against the snapshot", async () => {
    const path = relativePosixPath("records.bin");
    const content = Buffer.alloc(32 * 1024 * 1024 + 1);
    content[content.length - 1] = 1;
    const repository = await createTempRepository({ [path]: content });
    cleanups.push(repository.cleanup);
    const inventory = new NodeRepositoryInventory();
    const snapshot = await inventory.snapshot(repository.root);
    expect(snapshot.entries).toMatchObject([{ path, size: content.length, digest: sha256(content) }]);
    await expect(snapshot.read(path, content.length - 1)).rejects.toThrow("exceeds read limit");
    const read = await snapshot.read(path, content.length);
    expect(read.bytes.digest()).toBe(sha256(content));

    content[content.length - 1] = 2;
    await writeFile(join(repository.root, path), content);
    await expect(snapshot.read(path, content.length)).rejects.toThrow("changed");
    expect((await inventory.snapshot(repository.root)).fingerprint).not.toBe(snapshot.fingerprint);
  });

  it("keeps explicit aggregate limits even though the default inventory has no byte cap", async () => {
    const repository = await createTempRepository({ first: "abc", second: "def" });
    cleanups.push(repository.cleanup);
    const inventory = new NodeRepositoryInventory({ maxTotalBytes: 5 });
    await expect(inventory.snapshot(repository.root)).rejects.toThrow("total byte limit 5");
  });

  it("records an escaping symlink without traversing it", async () => {
    const repository = await createTempRepository({ "go.mod": "module example.com/service\n" });
    const outside = await createTempRepository({ "secret.txt": "outside\n" });
    cleanups.push(repository.cleanup, outside.cleanup);
    await mkdir(join(repository.root, ".agents"), { recursive: true });
    await symlink(outside.root, join(repository.root, ".agents", "skills"));

    const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
    const link = snapshot.entries.find((entry) => entry.path === ".agents/skills");

    expect(link).toMatchObject({ kind: "symlink", escapesRoot: true });
    expect(snapshot.entries.some((entry) => entry.path.endsWith("secret.txt"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("leaves out a socket that a running service keeps in the project", async () => {
    const repository = await createTempRepository({ "main.go": "package main\n" });
    const server = createServer();
    try {
      await new Promise<void>((ready) => server.listen(join(repository.root, "app.sock"), ready));
      const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
      expect(snapshot.entries.map((entry) => entry.path)).toEqual(["main.go"]);
    } finally {
      await new Promise((closed) => server.close(closed));
      await repository.cleanup();
    }
  });

  it("rejects a traversal that exceeds its resource budget", async () => {
    const repository = await createTempRepository({
      "a.txt": "a",
      "b.txt": "b",
    });
    cleanups.push(repository.cleanup);

    const inventory = new NodeRepositoryInventory({ maxEntries: 1 });

    await expect(inventory.snapshot(repository.root)).rejects.toThrow("entry limit");
  });

  it("skips git-ignored output directories but keeps ignored hidden configuration", async () => {
    const repository = await createTempRepository({
      ".gitignore": "tmp/\n.claude/\n",
      "go.mod": "module example.com/service\n",
      "tmp/cache/huge.bin": "x".repeat(64),
      ".claude/settings.local.json": "{}\n",
    });
    cleanups.push(repository.cleanup);
    await promisify(execFile)("git", ["init", "--quiet", repository.root]);

    const snapshot = await new NodeRepositoryInventory({ maxFileBytes: 32 }).snapshot(repository.root);
    const paths = snapshot.entries.map((entry) => entry.path);

    expect(paths.some((path) => path.startsWith("tmp"))).toBe(false);
    expect(paths).not.toContain(relativePosixPath(".claude/settings.local.json"));
  });

  it("skips ignored directories that appear after Git listed the ignored ones", async () => {
    const repository = await createTempRepository({
      ".gitignore": "/core/.build\ngen/\n",
      "core/source.swift": "let x = 1\n",
    });
    cleanups.push(repository.cleanup);
    await promisify(execFile)("git", ["init", "--quiet", repository.root]);
    const huge = "x".repeat(64);
    const inventory = new NodeRepositoryInventory({
      maxFileBytes: 32,
      maxTotalBytes: 48,
      loadIgnoreIndex: async (root) => {
        const index = await loadGitIgnoreIndex(root);
        // A build running beside the walk creates its output only now.
        await mkdir(join(root, "core/.build/out"), { recursive: true });
        await writeFile(join(root, "core/.build/out/actions.v1"), huge);
        await mkdir(join(root, "android/app/gen"), { recursive: true });
        await writeFile(join(root, "android/app/gen/R.java"), huge);
        await writeFile(join(root, "android/app/Main.java"), "class Main {}\n");
        return index;
      },
    });

    const paths = (await inventory.snapshot(repository.root)).entries.map((entry) => entry.path);

    expect(paths).toContain(relativePosixPath("core/source.swift"));
    expect(paths).toContain(relativePosixPath("android/app/Main.java"));
    expect(paths.some((path) => path.startsWith("core/.build") || path.startsWith("android/app/gen"))).toBe(false);
  });

  it("still rejects an oversized file that Git does not ignore, even when it appears during the walk", async () => {
    const repository = await createTempRepository({ ".gitignore": "gen/\n", "go.mod": "module m\n" });
    cleanups.push(repository.cleanup);
    await promisify(execFile)("git", ["init", "--quiet", repository.root]);
    const inventory = new NodeRepositoryInventory({
      maxFileBytes: 32,
      loadIgnoreIndex: async (root) => {
        const index = await loadGitIgnoreIndex(root);
        await mkdir(join(root, "out"), { recursive: true });
        await writeFile(join(root, "out/huge.bin"), "x".repeat(64));
        return index;
      },
    });

    await expect(inventory.snapshot(repository.root)).rejects.toThrow(
      "Repository file exceeds file byte limit: out/huge.bin",
    );
  });

  it("takes for code what Git does not ignore, whatever its folder is called", async () => {
    const module = "module example.com/tool\n\ngo 1.24\n";
    const repository = await createTempRepository({
      ".gitignore": "/dist/\n",
      "build/go.mod": module,
      "services/target/go.mod": module,
      "dist/go.mod": module,
      "vendor/other/go.mod": module,
      "node_modules/other/package.json": "{}\n",
    });
    cleanups.push(repository.cleanup);
    const git = async (...args: string[]) => await promisify(execFile)("git", ["-C", repository.root, ...args]);
    await git("init", "--quiet");
    const modules = async (staged: boolean) => (await new NodeRepositoryInventory().stackSnapshot(repository.root, staged))
      .entries.map(({ path }) => path).filter((path) => !path.startsWith(".")).sort();

    expect(await modules(false)).toEqual(["build/go.mod", "services/target/go.mod"]);
    await git("add", "build", "services", "vendor", "-f", "node_modules");
    expect(await modules(false)).toEqual(["build/go.mod", "services/target/go.mod"]);
    expect(await modules(true)).toEqual(["build/go.mod", "services/target/go.mod"]);
    await git("add", "-f", "dist");
    expect(await modules(false)).toContain("dist/go.mod");
  });

  it("skips ignored hidden output and vendor settings without deleting reports", async () => {
    const report = "x".repeat(256);
    const repository = await createTempRepository({
      ".gitignore": ".runs/\n.cache/\n.claude/\n",
      ".runs/history/report.json": report,
      ".cache/snapshot.txt": report,
      ".claude/settings.local.json": "{}\n",
      ".local/source.ts": "export {};\n",
    });
    cleanups.push(repository.cleanup);
    await promisify(execFile)("git", ["init", "--quiet", repository.root]);

    const snapshot = await new NodeRepositoryInventory({ maxTotalBytes: 128 }).snapshot(repository.root);
    const paths = snapshot.entries.map((entry) => entry.path);

    expect(paths.some((path) => path.startsWith(".runs/") || path.startsWith(".cache/"))).toBe(false);
    expect(paths).not.toContain(relativePosixPath(".claude/settings.local.json"));
    expect(paths).toContain(relativePosixPath(".local/source.ts"));
    expect(await readFile(join(repository.root, ".runs/history/report.json"), "utf8")).toBe(report);
    expect(await readFile(join(repository.root, ".cache/snapshot.txt"), "utf8")).toBe(report);
  });

  it("skips ignored work output inside agent configuration directories and keeps the configuration there", async () => {
    const capture = "x".repeat(256);
    const repository = await createTempRepository({
      ".gitignore": ".claude/compare/\n.codex/\n.agents/\n",
      ".claude/settings.json": "{}\n",
      ".claude/compare/home.png": capture,
      ".claude/compare/flow/recording.webm": capture,
      ".codex/config.toml": "model = \"x\"\n",
      ".codex/sessions/transcript.jsonl": capture,
      ".agents/skills/testing/SKILL.md": "# TDD\n",
      ".agents/cache/index.bin": capture,
    });
    cleanups.push(repository.cleanup);
    await promisify(execFile)("git", ["init", "--quiet", repository.root]);

    const snapshot = await new NodeRepositoryInventory({ maxTotalBytes: 128 }).snapshot(repository.root);
    const paths = snapshot.entries.map((entry) => entry.path);

    expect(paths.filter((path) => /compare|sessions|cache/u.test(path))).toEqual([]);
    expect(paths).toEqual(expect.arrayContaining([
      ".claude/settings.json",
      ".agents/skills/testing/SKILL.md",
    ].map((path) => relativePosixPath(path))));
  });

  it("keeps every harness surface inventoried when Git ignores it", async () => {
    const probe: ExecutableProbe = { probe: async () => ({ detected: false, path: null, version: null, diagnostics: [] }) };
    const repository = await createTempRepository({ "README.md": "x\n" });
    cleanups.push(repository.cleanup);
    const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
    const harnesses = portableHarnessAdapters(probe);

    const surfaces = (await Promise.all(harnesses.map((harness) => harness.inspect(snapshot))))
      .flatMap((inspection) => inspection.surfaces.map(({ path }) => path as string))
      .filter((path) => path.includes("/"));

    expect(surfaces.length).toBeGreaterThan(0);
    expect(surfaces.filter((path) => !inventoriedConfigurationPaths.some((kept) => path === kept || path.startsWith(`${kept}/`))))
      .toEqual([]);
  });

  it("does not walk into linked worktrees, submodules or nested clones, even inside ignored hidden directories", async () => {
    const repository = await createTempRepository({
      ".gitignore": ".claude/\n",
      "go.mod": "module example.com/service\n\ngo 1.24\n",
      "main.go": "package main\n",
      ".claude/settings.local.json": "{}\n",
    });
    cleanups.push(repository.cleanup);
    const git = (...args: string[]) => promisify(execFile)("git", ["-C", repository.root, "-c", "user.email=a@b", "-c", "user.name=t", ...args]);
    await git("init", "--quiet", "-b", "main");
    await git("add", ".");
    await git("commit", "--quiet", "-m", "base");
    await git("worktree", "add", "--quiet", ".claude/worktrees/feature", "-b", "feature");
    await mkdir(join(repository.root, "vendored-clone"), { recursive: true });
    await promisify(execFile)("git", ["init", "--quiet", join(repository.root, "vendored-clone")]);
    await writeFile(join(repository.root, "vendored-clone", "go.mod"), "module example.com/other\n");

    const snapshot = await new NodeRepositoryInventory().snapshot(repository.root);
    const paths = snapshot.entries.map((entry) => entry.path as string);

    expect(paths).not.toContain(".claude/settings.local.json");
    expect(paths).toContain("go.mod");
    expect(paths.filter((path) => path.startsWith(".claude/worktrees/") || path.startsWith("vendored-clone"))).toEqual([]);
  });
});
