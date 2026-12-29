import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { NodeRepositoryInventory } from "../../src/adapters/platform/repository-inventory/node-repository-inventory.js";
import { QualityProjector } from "../../src/adapters/project/quality/quality-projector.js";
import { FilesystemCatalog } from "../../src/catalog/filesystem-catalog.js";
import { DefaultResolver } from "../../src/domain/resolution/resolver.js";
import { ReadonlyBytes, capabilityId, componentRef, harnessTargetId } from "../../src/domain/shared/types.js";
import { registeredLanguages } from "../helpers/languages.js";

const execute = promisify(execFile);
const asset = `railguard-${process.platform}-${process.arch}`;
const cleanups: (() => Promise<void>)[] = [];
let files: ReadonlyMap<string, string>;

/** Stands in for the engine: reports its version and echoes what it was asked to run. */
function fakeEngine(version: string): string {
  return `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\necho "ran $* with $(cat)"\n`;
}

beforeAll(async () => {
  const catalogResult = await new FilesystemCatalog({
    catalogFile: resolve("railguard.yaml"),
    supportedLanguages: registeredLanguages(),
  }).load();
  if (catalogResult.kind !== "ready") throw new Error("Expected ready catalog");
  const resolution = new DefaultResolver().resolve({
    catalog: catalogResult.catalog,
    directSelections: [
      componentRef("git-gate:pre-commit-check"),
      componentRef("verification-profile:change-guard"),
    ],
    projectUnits: [],
    targets: [{
      target: harnessTargetId("codex"),
      capabilities: [capabilityId("project.instructions")],
    }],
  });
  if (resolution.kind !== "ready") throw new Error("Expected ready resolution");
  const empty = await mkdtemp(join(tmpdir(), "railguard-launcher-scan-"));
  cleanups.push(() => rm(empty, { recursive: true, force: true }));
  const projection = await new QualityProjector(
    { async probe() { return { detected: true, path: "/test/go", version: "test", diagnostics: [] }; } },
    { async executableDefaultHooks() { return []; } },
    { version: "1.2.3", repository: "example/railguard" },
    [],
  ).project(resolution, catalogResult.catalog, await new NodeRepositoryInventory().snapshot(empty), { projectUnits: [] } as never, [], { state: { selections: [] }, bytes: new ReadonlyBytes(Buffer.alloc(0)) });
  files = new Map(projection.units.flatMap((unit) =>
    unit.kind === "artifact" && unit.intent.kind === "file"
      ? [[unit.intent.path, Buffer.from(unit.intent.bytes.copy()).toString("utf8")] as const]
      : []));
});

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("repository launcher", () => {
  it("runs the cached engine of the pinned version without looking anywhere else", async () => {
    const sandbox = await launcherSandbox();
    await executable(join(sandbox.cache, "railguard", "1.2.3", "railguard"), fakeEngine("1.2.3"));
    await executable(join(sandbox.bin, "railguard"), fakeEngine("9.9.9"));

    const result = await sandbox.run(["check", "--changed"], "stdin");

    expect(result).toMatchObject({ code: 0, stdout: "ran check --changed with stdin\n" });
  });

  it("uses a railguard on PATH only when it is exactly the pinned version", async () => {
    const sandbox = await launcherSandbox();
    await executable(join(sandbox.bin, "railguard"), fakeEngine("1.2.3"));
    expect(await sandbox.run(["status"])).toMatchObject({ code: 0, stdout: "ran status with \n" });

    await executable(join(sandbox.bin, "railguard"), fakeEngine("1.2.4"));
    const other = await sandbox.run(["status"], "", { RAILGUARD_DOWNLOAD_URL: `file://${sandbox.root}/missing` });
    expect(other.code).toBe(127);
    expect(other.stderr).toContain("railguard 1.2.3 is not available");
  });

  it("downloads the release once, verifies it and runs it from the cache", async () => {
    const sandbox = await launcherSandbox();
    const release = join(sandbox.root, "release");
    await mkdir(release);
    const engine = fakeEngine("1.2.3");
    await writeFile(join(release, asset), engine);
    await writeFile(join(release, "SHA256SUMS"), `${createHash("sha256").update(engine).digest("hex")}  ${asset}\n`);
    const environment = { RAILGUARD_DOWNLOAD_URL: `file://${release}` };

    const first = await sandbox.run(["verify"], "", environment);
    await rm(release, { recursive: true });
    const second = await sandbox.run(["verify"], "", environment);

    expect(first).toMatchObject({ code: 0, stdout: "ran verify with \n" });
    expect(first.stderr).toContain(`downloading 1.2.3 ${asset}`);
    expect(second).toMatchObject({ code: 0, stdout: "ran verify with \n", stderr: "" });
  });

  it("runs the native Windows binary from Git Bash, which reports an emulated x86_64 on Arm", async () => {
    const sandbox = await launcherSandbox();
    await executable(join(sandbox.bin, "uname"), '#!/bin/sh\nif [ "$1" = -s ]; then echo MINGW64_NT-10.0-26200-ARM64; else echo x86_64; fi\n');
    const release = join(sandbox.root, "release");
    await mkdir(release);
    const engine = fakeEngine("1.2.3");
    await writeFile(join(release, "railguard-windows-arm64.exe"), engine);
    await writeFile(join(release, "SHA256SUMS"), `${createHash("sha256").update(engine).digest("hex")}  railguard-windows-arm64.exe\n`);

    const result = await sandbox.run(["status"], "", { RAILGUARD_DOWNLOAD_URL: `file://${release}` });

    expect(result).toMatchObject({ code: 0, stdout: "ran status with \n" });
    expect(result.stderr).toContain("downloading 1.2.3 railguard-windows-arm64.exe");
    expect(await readdir(join(sandbox.cache, "railguard", "1.2.3"))).toEqual(["railguard.exe"]);
  });

  it("refuses a download whose checksum does not match and caches nothing", async () => {
    const sandbox = await launcherSandbox();
    const release = join(sandbox.root, "release");
    await mkdir(release);
    await writeFile(join(release, asset), fakeEngine("1.2.3"));
    await writeFile(join(release, "SHA256SUMS"), `${"0".repeat(64)}  ${asset}\n`);

    const result = await sandbox.run(["check"], "", { RAILGUARD_DOWNLOAD_URL: `file://${release}` });

    expect(result.code).toBe(127);
    expect(result.stderr).toContain(`checksum mismatch for ${asset}`);
    expect(await readdir(join(sandbox.cache, "railguard", "1.2.3")).catch(() => [])).toEqual([]);
  });

  it("checks staged changes before commit and verifies the full repository before push", async () => {
    const sandbox = await launcherSandbox();
    await executable(join(sandbox.cache, "railguard", "1.2.3", "railguard"), fakeEngine("1.2.3"));
    expect(await sandbox.hook(".railguard/hooks/pre-commit", [])).toMatchObject({
      code: 0, stdout: "ran check --changed --staged --git-hook pre-commit with \n",
    });
    expect(await sandbox.hook(".railguard/hooks/pre-push", [])).toMatchObject({
      code: 0, stdout: "ran verify --git-hook pre-push with \n",
    });
  });

  it("pushes only a clean HEAD, including annotated tags, and permits deletions", async () => {
    const sandbox = await launcherSandbox();
    await executable(join(sandbox.cache, "railguard", "1.2.3", "railguard"), fakeEngine("1.2.3"));
    const remote = join(sandbox.root, "remote.git");
    await execute("git", ["init", "--bare", "--quiet", remote]);
    const git = (...args: string[]) => execute("git", [
      "-C", sandbox.repository, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args,
    ], { env: sandbox.environment({}) });
    await git("add", ".");
    await git("commit", "-qm", "init");
    await git("branch", "old");
    await git("commit", "-qm", "second", "--allow-empty");
    await git("tag", "-am", "release", "release");
    await git("config", "core.hooksPath", ".railguard/hooks");
    const push = (...refs: string[]) => git("push", remote, ...refs);
    await expect(push("HEAD:refs/heads/review", "release")).resolves.toMatchObject({
      stdout: expect.stringContaining("ran verify --git-hook pre-push"),
    });
    await expect(push("old")).rejects.toMatchObject({ stderr: expect.stringContaining("Only HEAD") });
    await writeFile(join(sandbox.repository, "local.txt"), "uncommitted");
    await expect(push("HEAD:refs/heads/work")).rejects.toMatchObject({ stderr: expect.stringContaining("commit or stash") });
    await push(":refs/heads/review");
  });

  describe("judges a push by what the destination and its default branch do not have", () => {
    it("moves another branch to commits of the default branch, in both directions", async () => {
      const remote = await pushSandbox();
      await remote.commit("protected.yaml", "v1");
      await remote.push("main");
      await remote.push("main:dev");
      const deployed = await remote.head();
      await remote.commit("protected.yaml", "v2");

      expect(await remote.push("main")).toEqual(["protected.yaml"]);
      expect(await remote.push("main:dev")).toEqual([]);
      await remote.git("checkout", "-q", deployed);
      expect(await remote.push("--force", "HEAD:dev")).toEqual([]);
      expect(await remote.push("--force", "HEAD:main")).toEqual(["protected.yaml"]);
    });

    it("leaves out what a branch merged from the default branch, and keeps its own changes", async () => {
      const remote = await pushSandbox();
      await remote.commit("protected.yaml", "v1");
      await remote.push("main");
      await remote.git("checkout", "-qb", "feature");
      await remote.commit("feature.txt", "one");
      await remote.push("feature");
      await remote.git("checkout", "-q", "main");
      await remote.commit("protected.yaml", "v2");
      await remote.push("main");
      await remote.git("checkout", "-q", "feature");
      await remote.git("merge", "-q", "--no-edit", "main");
      await remote.commit("later.txt", "two");

      expect(await remote.push("feature")).toEqual(["later.txt"]);
      await remote.commit("protected.yaml", "mine");
      expect(await remote.push("feature")).toEqual(["protected.yaml"]);
    });

    it("keeps a file whose merge changed what the default branch has", async () => {
      const remote = await pushSandbox();
      await remote.commit("protected.yaml", "v1");
      await remote.push("main");
      await remote.git("checkout", "-qb", "feature");
      await remote.commit("feature.txt", "one");
      await remote.push("feature");
      await remote.git("checkout", "-q", "main");
      await remote.commit("protected.yaml", "v2");
      await remote.commit("main.txt", "main");
      await remote.push("main");
      await remote.git("checkout", "-q", "feature");
      await remote.git("merge", "-q", "--no-commit", "--no-ff", "main");
      await remote.commit("protected.yaml", "v1");

      expect(await remote.push("feature")).toEqual(["protected.yaml"]);
    });

    it("keeps a file merged with conflicts", async () => {
      const remote = await pushSandbox();
      await remote.commit("shared.txt", "base");
      await remote.push("main");
      await remote.git("checkout", "-qb", "feature");
      await remote.commit("shared.txt", "feature");
      await remote.push("feature");
      await remote.git("checkout", "-q", "main");
      await remote.commit("shared.txt", "main");
      await remote.commit("main.txt", "main");
      await remote.push("main");
      await remote.git("checkout", "-q", "feature");
      await expect(remote.git("merge", "-q", "main")).rejects.toMatchObject({ code: 1 });
      await remote.commit("shared.txt", "both");

      expect(await remote.push("feature")).toEqual(["shared.txt"]);
    });

    it("compares with the destination alone while the default branch is not fetched, and says so", async () => {
      const remote = await pushSandbox();
      await remote.commit("a.txt", "a");
      await remote.push("main");
      await remote.git("checkout", "-qb", "feature");
      await remote.commit("feature.txt", "one");
      await remote.push("feature");
      const other = join(remote.root, "other");
      await execute("git", ["clone", "-q", "-b", "main", remote.url, other]);
      await execute("git", ["-C", other, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "theirs", "--allow-empty"]);
      await execute("git", ["-C", other, "push", "-q", "origin", "main"]);
      await remote.commit("later.txt", "two");

      expect(await remote.push("feature")).toEqual(["later.txt"]);
      expect(remote.messages()).toContain("Fetch the default branch");
    });
  });

  it("blocks Git hooks when the engine is unavailable", async () => {
    const sandbox = await launcherSandbox();
    const environment = { RAILGUARD_DOWNLOAD_URL: `file://${sandbox.root}/missing` };

    for (const event of ["pre-commit", "pre-push"]) {
      const result = await sandbox.hook(`.railguard/hooks/${event}`, [], environment);
      expect(result.code).toBe(127);
      expect(result.stderr).toContain("railguard 1.2.3 is not available");
    }
    expect(files.has(".railguard/hooks/commit-msg")).toBe(false);
  });

  it("passes the engine's exit status through a git hook", async () => {
    const sandbox = await launcherSandbox();
    await executable(join(sandbox.cache, "railguard", "1.2.3", "railguard"), "#!/bin/sh\nexit 8\n");

    expect((await sandbox.hook(".railguard/hooks/pre-commit", [])).code).toBe(8);
  });
});

/** A Git repository with the projected files, an isolated cache and a PATH without railguard. */
async function launcherSandbox() {
  const root = await mkdtemp(join(tmpdir(), "railguard-launcher-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "repository");
  const cache = join(root, "cache");
  const bin = join(root, "bin");
  const tools = join(root, "tools");
  await mkdir(bin, { recursive: true });
  await mkdir(tools, { recursive: true });
  // Only the tools the launcher and hooks use, so a gh or railguard on the host never leaks in.
  for (const tool of ["awk", "cat", "chmod", "curl", "git", "mkdir", "mktemp", "mv", "rm", "sha256sum", "shasum", "sysctl", "tr", "uname"]) {
    const found = await execute("sh", ["-c", `command -v ${tool} || true`]).then(({ stdout }) => stdout.trim());
    if (found.startsWith("/")) await symlink(found, join(tools, tool));
  }
  for (const [path, text] of files) await executable(join(repository, path), text);
  await execute("git", ["init", "--quiet", repository]);
  const environment = (extra: Readonly<Record<string, string>>) => ({
    HOME: root,
    XDG_CACHE_HOME: cache,
    PATH: `${bin}:${tools}`,
    ...extra,
  });
  const run = (file: string, args: readonly string[], stdin: string, extra: Readonly<Record<string, string>>) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun) => {
      const child = execFile(file, [...args], { cwd: repository, env: environment(extra) }, (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolveRun({ code, stdout, stderr });
      });
      child.stdin?.end(stdin);
    });
  return {
    root,
    repository,
    environment,
    cache,
    bin,
    run: (args: readonly string[], stdin = "", extra: Readonly<Record<string, string>> = {}) =>
      run(join(repository, ".railguard/bin/railguard"), args, stdin, extra),
    hook: (path: string, args: readonly string[], extra: Readonly<Record<string, string>> = {}) =>
      run(join(repository, path), args, "", extra),
  };
}

/** A remote whose default branch is main, and a push that reports the files its hook has judged. */
async function pushSandbox() {
  const sandbox = await launcherSandbox();
  await executable(join(sandbox.cache, "railguard", "1.2.3", "railguard"),
    '#!/bin/sh\nif [ "$1" = --version ]; then echo 1.2.3; exit 0; fi\n' +
    'while [ "$1" != --base ]; do shift; done\n' +
    'case "$2" in *[!0]*) git diff --name-only "$2" HEAD | awk \'{ print "judged " $0 }\' >&2 ;; esac\n');
  const url = join(sandbox.root, "remote.git");
  await execute("git", ["init", "--bare", "-q", "-b", "main", url]);
  const git = (...args: string[]) => execute("git", [
    "-C", sandbox.repository, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args,
  ], { env: sandbox.environment({}) });
  await git("checkout", "-qb", "main");
  await git("add", ".");
  await git("commit", "-qm", "init");
  await git("config", "core.hooksPath", ".railguard/hooks");
  let messages = "";
  return {
    root: sandbox.root,
    url,
    git,
    messages: () => messages,
    head: async () => (await git("rev-parse", "HEAD")).stdout.trim(),
    commit: async (path: string, text: string) => {
      await writeFile(join(sandbox.repository, path), `${text}\n`);
      await git("add", path);
      await git("commit", "-qm", `${path} ${text}`, "--no-verify");
    },
    push: async (...refs: string[]) => {
      messages = (await git("push", "-q", url, ...refs)).stderr;
      return messages.split("\n").filter((line) => line.startsWith("judged ")).map((line) => line.slice(7)).sort();
    },
  };
}

async function executable(path: string, text: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
  await chmod(path, 0o755);
}
