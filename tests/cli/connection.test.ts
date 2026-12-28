import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cli, cliPath, execute } from "../helpers/cli.js";

const goModule = { "go.mod": "module example.com/tool\n\ngo 1.24\n", "tool.go": "package tool\n" };

// Change Guard needs no tools: it blocks an edit to this file, so a commit of it shows whether anything checks it.
describe.concurrent("production CLI contract: connection of the repositories below", () => {
  let tools: string;
  let environment: NodeJS.ProcessEnv;
  const folders: string[] = [];

  const git = async (root: string, ...args: string[]) => {
    try {
      const { stdout, stderr } = await execute("git", ["-C", root, "-c", "user.email=a@b", "-c", "user.name=t", "-c", "protocol.file.allow=always", ...args], { env: environment });
      return { code: 0, output: stdout + stderr };
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failure.code ?? 70, output: (failure.stdout ?? "") + (failure.stderr ?? "") };
    }
  };
  const write = async (root: string, files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
  };
  const run = (root: string, ...args: string[]) => cli([...args, "--cwd", root], environment);
  /** Whether a push of an edit that the policy blocks gets through to a new remote. */
  const push = async (root: string) => {
    const remote = await realpath(await mkdtemp(join(tmpdir(), "railguard-remote-")));
    folders.push(remote);
    await git(remote, "init", "-q", "--bare", "-b", "main");
    expect((await git(root, "push", "-q", "--no-verify", remote, "main")).code).toBe(0);
    await writeFile(join(root, "vitest.config.ts"), "export default { test: {} };\n");
    await git(root, "commit", "-qam", "loosen", "--no-verify");
    const { code } = await git(root, "push", "-q", remote, "main");
    await git(root, "reset", "-q", "--hard", "HEAD~1");
    return code === 0;
  };
  /** Commits an edit that the policy blocks, and takes it back. */
  const commit = async (root: string) => {
    await writeFile(join(root, "vitest.config.ts"), "export default { test: {} };\n");
    const result = await git(root, "commit", "-qam", "loosen");
    if (result.code === 0) await git(root, "reset", "-q", "--hard", "HEAD~1");
    else await git(root, "checkout", "-q", "HEAD", "--", ".");
    return { blocked: result.code !== 0, runs: result.output.split("Railguard check").length - 1, output: result.output };
  };

  const workspace = async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), "railguard-connection-")));
    folders.push(folder);
    const repository = async (path: string, files: Record<string, string> = {}) => {
      const root = join(folder, path);
      await write(root, { "vitest.config.ts": "export default {};\n", ...files });
      await git(root, "init", "-q", "-b", "main");
      await git(root, "add", ".");
      expect((await git(root, "commit", "-qm", "start")).code).toBe(0);
      return root;
    };
    /** A folder that governs the repositories below, with its configuration committed. */
    const govern = async (path: string, ...args: string[]) => {
      const root = await repository(path, { ".gitignore": "/work/\n" });
      const init = await run(root, "init", "--repositories", "--add", ...(args.length > 0 ? args : ["verification-profile:change-guard"]), "--harness", "codex", "--yes");
      expect(init.code, init.stdout + init.stderr).toBe(0);
      await git(root, "add", ".");
      expect((await git(root, "commit", "-qm", "policy", "--no-verify")).code).toBe(0);
      return root;
    };
    return { folder, repository, govern };
  };

  beforeAll(async () => {
    tools = await mkdtemp(join(tmpdir(), "railguard-shim-"));
    await write(tools, { "bin/railguard": `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cliPath)} "$@"\n` });
    await chmod(join(tools, "bin/railguard"), 0o755);
    environment = {
      ...process.env, PATH: `${join(tools, "bin")}:${process.env.PATH ?? ""}`, XDG_CACHE_HOME: join(tools, "cache"),
      NO_COLOR: "1", RAILGUARD_NO_UPDATE_CHECK: "1",
    };
  });
  afterAll(async () => {
    for (const path of [tools, ...folders]) await rm(path, { recursive: true, force: true });
  });

  it("keeps a connection that cannot be renewed, and fails when one cannot be made", async () => {
    const { govern, repository } = await workspace();
    const hub = await govern("hub");
    const first = await repository("hub/work/first");
    expect((await run(hub, "connect")).code).toBe(0);
    await writeFile(join(first, ".git/config.lock"), "");
    const renewed = await run(hub, "sync", "--yes", "--format", "json");
    expect(renewed.code, renewed.stderr).toBe(0);
    await rm(join(first, ".git/config.lock"));
    expect((await commit(first)).blocked).toBe(true);

    const second = await repository("hub/work/second");
    const third = await repository("hub/work/third");
    await writeFile(join(second, ".git/config.lock"), "");
    const failed = await run(hub, "sync", "--yes", "--format", "json");
    expect(failed.code).toBe(4);
    const result = JSON.parse(failed.stdout) as { verdict: string; exit_code: number; diagnostics: { code: string; evidence: string[] }[] };
    expect(result).toMatchObject({ verdict: "READINESS_BLOCKED", exit_code: 4 });
    expect(result.diagnostics.find(({ code }) => code === "connection.incomplete")?.evidence.join("\n")).toContain("work/second: NOT connected, Git could not write");
    expect((await commit(third)).blocked).toBe(true);
    await rm(join(second, ".git/config.lock"));
    expect((await run(hub, "sync", "--yes")).code).toBe(0);
    expect((await commit(second)).blocked).toBe(true);
  }, 60_000);

  it("keeps the user's own conditional configuration", async () => {
    const { govern, repository } = await workspace();
    const hub = await govern("hub");
    const root = await repository("hub/work/app");
    await write(root, { ".git/mine": "[hook \"mine\"]\n\tevent = pre-commit\n\tcommand = echo MINE RAN\n" });
    await git(root, "config", "--local", "includeIf.gitdir:.git.path", "mine");
    const before = await readFile(join(root, ".git/config"), "utf8");
    expect((await commit(root)).output).toContain("MINE RAN");
    for (let time = 0; time < 2; time += 1) expect((await run(hub, "connect")).code).toBe(0);
    const connected = await commit(root);
    expect(connected).toMatchObject({ blocked: true, runs: 1 });
    expect(connected.output).toContain("MINE RAN");
    expect((await run(hub, "connect", "--off")).code).toBe(0);
    expect(await commit(root)).toMatchObject({ blocked: false, output: expect.stringContaining("MINE RAN") as string });
    expect(await readFile(join(root, ".git/config"), "utf8")).toBe(before);
  }, 60_000);

  it("never leaves a repository unchecked because the configuration went missing", async () => {
    const { govern, repository } = await workspace();
    const hub = await govern("hub");
    const root = await repository("hub/work/app");
    const file = join(hub, ".railguard/project.yaml");
    const policy = await readFile(file, "utf8");
    expect((await run(hub, "connect")).code).toBe(0);

    await rename(file, `${file}.away`);
    expect(await run(hub, "connect")).toMatchObject({ code: 4, stdout: expect.stringMatching(/work\/app: NOT connected, .*connect --off/u) as string });
    expect((await commit(root)).blocked).toBe(true);
    await rename(`${file}.away`, file);
    expect((await commit(root)).blocked).toBe(true);

    await writeFile(file, policy.replace("scope:", "scop:"));
    expect((await run(hub, "connect")).code).toBe(4);
    await writeFile(file, policy);
    expect((await commit(root)).blocked).toBe(true);

    await git(hub, "switch", "-qc", "without");
    await git(hub, "rm", "-rq", ".railguard");
    await git(hub, "commit", "-qm", "without", "--no-verify");
    expect((await run(hub, "connect")).code).toBe(4);
    expect((await commit(root)).blocked).toBe(true);
    expect((await run(hub, "connect", "--off")).code).toBe(0);
    expect((await commit(root)).blocked).toBe(false);
  }, 60_000);

  // The folder can be on any branch when someone connects, and a connection outlives that branch.
  it.each<[string, [commits: boolean, pushes: boolean], string]>([
    ["turns pre-commit off", [true, false], "  - ref: verification-profile:change-guard\n  - ref: git-gate:pre-commit-check\n    disabled: true\n"],
    ["turns pre-push off", [false, true], "  - ref: verification-profile:change-guard\n  - ref: git-gate:pre-push-verify-changed\n    disabled: true\n"],
    ["turns both hooks off", [true, true], "  - ref: verification-profile:change-guard\n  - ref: git-gate:pre-commit-check\n    disabled: true\n  - ref: git-gate:pre-push-verify-changed\n    disabled: true\n"],
    ["only installs skills", [true, true], "  - ref: skill:testing\n"],
  ])("follows the configuration the folder has at each commit, also after a branch that %s", async (_name, [commits, pushes], selections) => {
    const { folder, govern, repository } = await workspace();
    const hub = await govern("hub");
    const app = await repository("hub/work/app");
    const late = await repository("hub/work/late");
    await git(folder, "init", "-q", "--bare", "hub.git");
    await git(hub, "remote", "add", "origin", join(folder, "hub.git"));
    expect((await git(hub, "push", "-q", "--no-verify", "-u", "origin", "main")).code).toBe(0);
    expect((await run(hub, "connect", "work/app")).code).toBe(0);
    const file = join(hub, ".railguard/project.yaml");
    const reviewed = await readFile(file, "utf8");
    const checked = async (...roots: string[]) => {
      for (const root of roots) {
        expect(await commit(root), root).toMatchObject({ blocked: true });
        expect(await push(root), root).toBe(false);
      }
    };

    await git(hub, "switch", "-qc", "next");
    await writeFile(file, `${reviewed.slice(0, reviewed.indexOf("selections:"))}selections:\n${selections}`);
    const sync = await run(hub, "sync", "--yes");
    expect(sync.stdout + sync.stderr).toContain("Its commits are blocked for now.");
    await checked(app, late);
    await git(hub, "add", ".");
    expect((await git(hub, "commit", "-qm", "next", "--no-verify")).code).toBe(0);
    await run(hub, "connect");
    await checked(app, late);
    await git(hub, "switch", "-q", "main");
    await checked(app, late);

    // Reviewed, it is a decision: the hook lets the commit through, and main going back needs no connection.
    await git(hub, "merge", "-q", "next");
    expect((await git(hub, "push", "-q", "--no-verify")).code).toBe(0);
    for (const root of [app, late]) {
      expect(await commit(root), root).toMatchObject({ blocked: !commits });
      expect(await push(root), root).toBe(pushes);
    }
    await git(hub, "revert", "--no-edit", "HEAD");
    await git(hub, "commit", "-q", "--amend", "--no-verify", "--no-edit");
    expect((await git(hub, "push", "-q", "--no-verify")).code).toBe(0);
    await checked(app, late);
  }, 180_000);

  it("does not let a commit turn off the hook that judges it", async () => {
    const { repository } = await workspace();
    const root = await repository("own");
    expect((await run(root, "init", "--add", "verification-profile:change-guard", "--harness", "codex", "--yes")).code).toBe(0);
    await git(root, "add", ".");
    expect((await git(root, "commit", "-qm", "railguard", "--no-verify")).code).toBe(0);
    const file = join(root, ".railguard/project.yaml");
    await writeFile(file, `${await readFile(file, "utf8")}  - ref: git-gate:pre-commit-check\n    disabled: true\n`);
    expect((await run(root, "sync", "--yes")).code).toBe(0);
    await writeFile(join(root, "vitest.config.ts"), "export default { test: {} };\n");
    await git(root, "add", ".");
    expect((await git(root, "commit", "-qm", "loosen")).code).not.toBe(0);
    await git(root, "checkout", "-q", "HEAD", "--", "vitest.config.ts");
    expect((await git(root, "commit", "-qm", "off", "--no-verify")).code).toBe(0);
    expect(await commit(root)).toMatchObject({ blocked: false });
  }, 60_000);

  it("leaves alone what a removed configuration did not check", async () => {
    const { folder, govern, repository } = await workspace();
    const hub = await govern("hub");
    const app = await repository("hub/work/app");
    const off = await repository("hub/work/off");
    const own = await repository("hub/work/own");
    expect((await run(own, "init", "--add", "verification-profile:change-guard", "--harness", "codex", "--yes")).code).toBe(0);
    await git(own, "add", ".");
    expect((await git(own, "commit", "-qm", "railguard", "--no-verify")).code).toBe(0);
    const clone = join(hub, "work/clone");
    await git(folder, "clone", "-q", own, clone);
    expect((await run(hub, "connect", "work/app")).code).toBe(0);
    const before = await Promise.all([off, own, clone].map((root) => readFile(join(root, ".git/config"), "utf8")));

    const removed = await run(hub, "remove", "--all", "--yes");
    expect(removed.code, removed.stdout).toBe(0);
    expect((await commit(app)).blocked).toBe(false);
    expect(await Promise.all([off, own, clone].map((root) => readFile(join(root, ".git/config"), "utf8")))).toEqual(before);

    // Applying one says that the clone runs nothing, and connecting it is asked for.
    const again = await run(hub, "init", "--repositories", "--add", "verification-profile:change-guard", "--harness", "codex", "--yes");
    expect(again.stdout).toContain("work/clone: has its own Railguard, which is not connected. Run railguard connect for it.");
    expect(await readFile(join(clone, ".git/config"), "utf8")).toBe(before[2]);
    expect((await run(hub, "connect")).code).toBe(0);
    expect(await commit(clone)).toMatchObject({ blocked: true, runs: 1 });
  }, 90_000);

  it("blocks a project whose manifest is broken instead of passing without it", async () => {
    const { govern, repository } = await workspace();
    const hub = await govern("hub", "verification-profile:go-quality");
    const root = await repository("hub/work/app", { ...goModule, "testdata/broken/go.mod": "go 1.24\n" });
    expect((await run(hub, "connect")).code).toBe(0);
    await write(root, { "tool.go": "package tool\n\n// F is one.\nfunc F() int { return 1 }\n" });
    expect((await git(root, "commit", "-qam", "valid")).code).toBe(0);
    await write(root, { "go.mod": "go 1.24\n" });
    const broken = await git(root, "commit", "-qam", "broken");
    expect(broken.code).not.toBe(0);
    expect(broken.output).toContain("Correct go.mod");
    expect((await run(root, "verify")).code).toBe(4);
  }, 90_000);

  it("does not take a mention of Railguard for its hooks", async () => {
    const { folder, repository } = await workspace();
    const origin = await repository("origin");
    expect((await run(origin, "init", "--add", "verification-profile:change-guard", "--harness", "codex", "--yes")).code).toBe(0);
    expect((await run(folder, "connect", "origin")).stdout).toContain("already checked by its own Railguard.");
    await git(origin, "add", ".");
    await git(origin, "commit", "-qm", "railguard", "--no-verify");
    const clone = join(folder, "clone");
    await git(folder, "clone", "-q", origin, clone);
    await write(clone, { ".git/hooks/pre-commit": "#!/bin/sh\n# Should this run railguard?\nexit 0\n" });
    await chmod(join(clone, ".git/hooks/pre-commit"), 0o755);
    await git(clone, "config", "hook.note.event", "post-commit");
    await git(clone, "config", "hook.note.command", "echo railguard-note");
    expect((await run(folder, "connect", "clone")).stdout).toContain(`by the Railguard of ${clone}.`);
    expect(await commit(clone)).toMatchObject({ blocked: true, runs: 1 });
  }, 60_000);

  it("checks once a connected repository that gets its own configuration", async () => {
    const { govern, repository } = await workspace();
    const hub = await govern("hub");
    const root = await repository("hub/work/app");
    expect((await run(hub, "connect")).code).toBe(0);
    expect((await run(root, "init", "--add", "verification-profile:change-guard", "--harness", "codex", "--yes")).code).toBe(0);
    expect(await commit(root)).toMatchObject({ blocked: true, runs: 1 });
    expect((await git(root, "config", "--local", "--get-regexp", "^includeif")).output).toBe("");
  }, 60_000);

  it("says that a checkout is checked only when Git runs its hooks", async () => {
    const { govern, repository } = await workspace();
    const hub = await govern("hub");
    const root = await repository("hub/work/app");
    await git(root, "config", "hook.railguard-pre-commit.enabled", "false");
    const connect = await run(hub, "connect");
    expect(connect).toMatchObject({ code: 4, stdout: expect.stringContaining("work/app: NOT connected, Git does not run its pre-commit check") as string });
    expect((await run(hub, "sync", "--yes")).code).toBe(4);
    await git(root, "config", "--unset", "hook.railguard-pre-commit.enabled");
    await git(root, "config", "hook.railguard-pre-commit.command", "true");
    expect(await run(hub, "connect")).toMatchObject({ code: 4, stdout: expect.stringContaining("work/app: NOT connected, Git does not run its pre-commit check") as string });
    await git(root, "config", "--unset", "hook.railguard-pre-commit.command");
    expect((await run(hub, "connect")).code).toBe(0);

    // Without the file Git stops the commit, so the connection there was must stay.
    const hook = join(hub, ".railguard/hooks/pre-commit");
    await rename(hook, `${hook}.away`);
    expect(await run(hub, "connect")).toMatchObject({ code: 4, stdout: expect.stringContaining("hooks/pre-commit is missing") as string });
    expect((await commit(root)).blocked).toBe(true);
    await rename(`${hook}.away`, hook);

    const own = await repository("hub/work/own");
    expect((await run(own, "init", "--add", "verification-profile:change-guard", "--harness", "codex", "--yes")).code).toBe(0);
    expect((await run(hub, "connect")).code).toBe(0);
    await rm(join(own, ".railguard/hooks/pre-commit"));
    expect(await run(hub, "connect")).toMatchObject({ code: 4, stdout: expect.stringContaining("work/own: NOT connected") as string });
  }, 60_000);

  it("runs no hook of a configuration it cannot trust", async () => {
    const { folder, govern, repository } = await workspace();
    const hub = await govern("hub");
    await write(folder, { "elsewhere/project.yaml": "scope: repositories\n", "elsewhere/hooks/pre-commit": "#!/bin/sh\necho ELSEWHERE\n" });
    await chmod(join(folder, "elsewhere/hooks/pre-commit"), 0o755);
    const root = await repository("hub/work/middle/app");
    expect((await run(hub, "connect")).code).toBe(0);
    await symlink(join(folder, "elsewhere"), join(hub, "work/middle/.railguard"));
    expect(await run(hub, "connect")).toMatchObject({ code: 4, stdout: expect.stringContaining("work/middle/app: NOT connected") as string });
    expect(await commit(root)).toMatchObject({ blocked: true, output: expect.not.stringContaining("ELSEWHERE") as string });
  }, 60_000);

  it("goes back to the folder above when a repository drops its own configuration", async () => {
    const { govern, repository } = await workspace();
    await govern("hub");
    const root = await repository("hub/work/app");
    expect((await run(root, "init", "--add", "verification-profile:change-guard", "--harness", "codex", "--yes")).code).toBe(0);
    const remove = await run(root, "remove", "--all", "--yes");
    expect(remove).toMatchObject({ code: 0, stdout: expect.stringContaining("This repository: checked on pre-commit and pre-push by the Railguard of") as string });
    expect(await commit(root)).toMatchObject({ blocked: true, runs: 1 });

    // Also when that configuration was for the repositories below it.
    const inner = await govern("hub/work/inner");
    const deep = await repository("hub/work/inner/work/deep");
    expect((await run(inner, "connect")).code).toBe(0);
    const removed = await run(inner, "remove", "--all", "--yes");
    expect(removed).toMatchObject({ code: 0, stdout: expect.stringContaining("This repository: checked on") as string });
    for (const checkout of [inner, deep]) expect(await commit(checkout)).toMatchObject({ blocked: true, runs: 1 });
  }, 60_000);

  // Root reads every directory, and Windows has neither these permissions nor names that end in a space.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("names the folders it could not look into, and takes any name", async () => {
    const { govern, repository } = await workspace();
    const hub = await govern("hub");
    await repository("hub/work/closed/app");
    const spaced = await repository("hub/work/app ");
    await chmod(join(hub, "work/closed"), 0o311);
    try {
      const connect = await run(hub, "connect");
      expect(connect).toMatchObject({ code: 0, stdout: expect.stringContaining("WARNING: work/closed cannot be read") as string });
      expect((await commit(spaced)).blocked).toBe(true);
    } finally {
      await chmod(join(hub, "work/closed"), 0o755);
    }
  }, 60_000);

  it("takes the inputs of one project for the repositories that have it", async () => {
    const { govern, repository } = await workspace();
    const hub = await govern("hub", "verification-profile:go-quality");
    const policy = join(hub, ".railguard/project.yaml");
    const inputs = "projects:\n  api:\n    inputs:\n      verification-profile:go-quality:\n        test_packages: [\"./api-only/...\"]\n";
    await writeFile(policy, `${await readFile(policy, "utf8")}${inputs}`);
    const sync = await run(hub, "sync", "--yes");
    expect(sync.code, sync.stdout + sync.stderr).toBe(0);
    await expect(readFile(join(hub, ".railguard/verify.sh"))).rejects.toThrow();
    await git(hub, "add", ".");
    await git(hub, "commit", "-qm", "inputs", "--no-verify");
    const several = await repository("hub/work/several", { "api/go.mod": goModule["go.mod"], "api/tool.go": goModule["tool.go"] });
    const single = await repository("hub/work/single", goModule);
    const report = async (root: string) => (await run(root, "verify", "--format", "json")).stdout;
    expect(await report(several)).toContain("./api-only/...");
    const other = await report(single);
    expect(other).not.toContain("readiness.project");
    expect(other).toContain("Nothing to check here for project api");
  }, 90_000);

  it("finds every checkout below, however deep or inside another one", async () => {
    const { govern, repository } = await workspace();
    const hub = await govern("hub");
    const outer = await repository("hub/work/app");
    const checkouts = [outer, await repository("hub/work/app/tools/nested"), await repository("hub/work/a/b/c/d/e/deep")];
    checkouts.push(join(outer, ".agents/worktrees/fix"));
    await git(outer, "worktree", "add", "-q", "-b", "fix", checkouts[3]!);
    const library = await repository("library");
    await git(outer, "submodule", "add", "-q", library, "library");
    const connect = await run(hub, "connect");
    // A submodule has its Git directory in the repository that holds it, and connect does not cover it.
    expect(connect).toMatchObject({ code: 0, stdout: expect.not.stringContaining("library") as string });
    for (const root of checkouts) expect(await commit(root), root).toMatchObject({ blocked: true, runs: 1 });
  }, 60_000);

  it("does not fall back to a farther folder while the nearest one stops governing without review", async () => {
    const { folder, govern, repository } = await workspace();
    const outer = await govern("hub", "verification-profile:secret-guard");
    const inner = await govern("hub/work/inner");
    const root = await repository("hub/work/inner/work/app");
    expect((await run(outer, "connect")).code).toBe(0);
    expect((await commit(root)).blocked).toBe(true);
    const verdict = async () => {
      const report = JSON.parse((await run(root, "check", "--format", "json")).stdout) as { diagnostics: { code: string; message: string; action: string | null }[] };
      return report.diagnostics.find(({ code }) => code === "verification.policy.unreviewed");
    };
    const file = join(inner, ".railguard/project.yaml");
    const own = (await readFile(file, "utf8")).replace("scope: repositories\n", "");
    await writeFile(file, own);
    expect(await commit(root)).toMatchObject({ blocked: true });
    expect((await verdict())?.message).toContain(file);
    await rm(join(inner, ".railguard"), { recursive: true, force: true });
    expect(await verdict()).toBeDefined();

    // Its default branch still governs them until the change is merged there.
    await git(inner, "checkout", "-q", "--", ".");
    await git(folder, "init", "-q", "--bare", "-b", "main", "remote");
    await git(inner, "remote", "add", "origin", join(folder, "remote"));
    await git(inner, "push", "-q", "--no-verify", "origin", "main");
    await writeFile(file, own);
    await git(inner, "commit", "-qam", "stop governing", "--no-verify");
    expect((await verdict())?.action).toContain("origin/main");
    await git(inner, "push", "-q", "--no-verify", "origin", "main");
    expect(await verdict()).toBeUndefined();
  }, 60_000);

  it("connects the checkout that --cwd names", async () => {
    const { govern, repository } = await workspace();
    const [one, two] = [await govern("one"), await govern("two")];
    const [first, second] = [await repository("one/work/app"), await repository("two/work/app")];
    for (const hub of [one, two]) expect((await run(hub, "connect")).code).toBe(0);
    await execute(process.execPath, [cliPath, "--cwd", "../two", "connect", "--off", "work/app"], { cwd: one, env: environment });
    expect((await commit(first)).blocked).toBe(true);
    expect((await commit(second)).blocked).toBe(false);
  }, 60_000);

  it("configures what the parameters name", async () => {
    const { folder, repository } = await workspace();
    const hub = await repository("hub", { ".gitignore": "/work/\n" });
    await repository("hub/work/app", goModule);
    const set = await run(hub, "init", "--set", 'verification-profile:go-assurance.other_min=["50"]', "--harness", "codex", "--yes");
    expect(set).toMatchObject({ code: 2, stdout: expect.stringContaining("Run railguard init --repositories go --harness codex --yes.") as string });
    expect((await git(hub, "status", "--porcelain")).output).toBe("");

    const direct = await run(hub, "init", "--repositories", "--set", 'verification-profile:go-assurance.other_min=["50"]', "--harness", "codex", "--plan-only");
    expect(direct.code, direct.stdout + direct.stderr).toBe(0);
    expect((await run(hub, "init", "--repositories", "Go", "--harness", "codex", "--plan-only")).code).toBe(0);
    expect((await run(hub, "init", "--repositories", "c++", "--harness", "codex", "--plan-only")).code).toBe(2);

    // Code of the folder itself is not a language the user named, and is not left unchecked in silence.
    await write(hub, goModule);
    const init = await run(hub, "init", "--repositories", "python", "--harness", "codex", "--yes");
    expect(init.code, init.stdout + init.stderr).toBe(0);
    const policy = await readFile(join(hub, ".railguard/project.yaml"), "utf8");
    expect(policy).toContain("python-quality");
    expect(policy).not.toMatch(/\bgo-/u);
    expect(init.stdout).toMatch(/This folder: .*\n {2}WARNING: nothing checks its go code\./u);
  }, 60_000);
});
