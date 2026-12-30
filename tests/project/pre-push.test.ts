import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, it } from "vitest";
import { cli, cliPath, engineVersion, execute } from "../helpers/cli.js";

it("enforces the outgoing change on first pushes and updates to a non-origin remote", { tags: ["portable"], timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "railguard push "));
  const repo = join(root, "working tree");
  const remote = join(root, "published.git");
  const cache = join(root, "cache");
  const engine = join(cache, "railguard", engineVersion);
  const env = {
    ...process.env, XDG_CACHE_HOME: cache, RAILGUARD_NO_UPDATE_CHECK: "1", NO_COLOR: "1",
    // Git Bash can run the launcher on PATH without treating it as a cached .exe.
    PATH: [engine, process.env.PATH].join(delimiter),
    TEST_NODE: process.execPath, TEST_CLI: cliPath,
  };
  const git = (...args: string[]) => execute("git", [
    "-C", repo, "-c", "user.email=dev@example.org", "-c", "user.name=Test", ...args,
  ], { env });
  const push = (...refs: string[]) => git("push", "publish", ...refs);
  try {
    await mkdir(engine, { recursive: true });
    await writeFile(join(engine, "railguard"), '#!/bin/sh\nexec "$TEST_NODE" "$TEST_CLI" "$@"\n', { mode: 0o755 });
    await execute("git", ["init", "-q", "-b", "main", repo]);
    await execute("git", ["init", "-q", "--bare", "-b", "master", remote]);
    await git("remote", "add", "publish", remote);
    const init = await cli([
      "init", "--add", "verification-profile:change-guard", "--harness", "codex", "--yes", "--cwd", repo,
      "--set", 'verification-profile:change-guard.max_changed_lines=["1"]',
      "--set", 'verification-profile:change-guard.finding_policy=["change-size=block"]',
    ], env);
    expect(init.code, init.stdout + init.stderr).toBe(0);
    const file = join(repo, "example.ts");
    await writeFile(file, "one\n");
    await git("add", ".");
    await git("commit", "-qm", "initial");
    const first = await push("main", "HEAD:refs/heads/other");
    expect(first.stdout).toContain("1 changed line(s)");
    expect(first.stdout.match(/Railguard verify/g)).toHaveLength(1);

    await writeFile(file, "one\ntwo\n");
    await git("commit", "-qam", "one more line");
    // The remote has published branches, but its HEAD still points to unborn master.
    await expect(push("HEAD:refs/heads/feature")).rejects.toMatchObject({
      stdout: expect.not.stringContaining("2 changed line(s)"),
      stderr: expect.stringContaining("set the default branch"),
    });
    await git("-C", remote, "symbolic-ref", "HEAD", "refs/heads/main");
    expect((await push("HEAD:refs/heads/feature")).stdout).toContain("1 changed line(s)");

    await git("tag", "-am", "release", "release");
    const update = await push("main", "release");
    expect(update.stdout).toContain("1 changed line(s)");
    expect(update.stdout.match(/Railguard verify/g)).toHaveLength(1);

    // Changing the URL preserves publish/main locally. Neither destination below has that tip.
    const replacement = join(root, "replacement.git");
    await execute("git", ["init", "-q", "--bare", "-b", "trunk", replacement]);
    await git("remote", "set-url", "publish", replacement);
    await expect(push("main")).rejects.toMatchObject({ stdout: expect.stringContaining("2 changed line(s)") });
    await execute("git", ["-C", replacement, "fetch", remote, "refs/heads/other:refs/heads/trunk"]);
    expect((await push("main")).stdout).toContain("1 changed line(s)");
    const tip = await git("-C", replacement, "commit-tree", "trunk^{tree}", "-p", "trunk", "-m", "remote only");
    await git("-C", replacement, "update-ref", "refs/heads/trunk", tip.stdout.trim());
    await expect(push("HEAD:refs/heads/new")).rejects.toMatchObject({
      stderr: expect.stringContaining("fetch the default branch history"),
    });
    await git("remote", "set-url", "publish", remote);

    await writeFile(file, "one\ntwo\nthree\nfour\nfive\n");
    await git("commit", "-qam", "three more lines");
    await expect(push("main")).rejects.toMatchObject({ stdout: expect.stringContaining("3 changed line(s)") });
    await expect(push("HEAD:refs/heads/topic")).rejects.toMatchObject({ stdout: expect.stringContaining("3 changed line(s)") });
    await expect(push("main", "HEAD:refs/heads/other")).rejects.toMatchObject({
      stderr: expect.stringContaining("separately"),
    });
    // A new branch answers for what it adds to the published branch it starts from, not to the default one.
    await git("push", "--no-verify", "publish", "HEAD:refs/heads/develop");
    await git("switch", "-qc", "fix");
    await writeFile(file, "one\ntwo\nthree\nfour\nfive\nsix\n");
    await git("commit", "-qam", "a sixth line");
    // That branch moved, and its new tip is not here: say so instead of blaming its commits on this push.
    const moved = await git("-C", remote, "commit-tree", "develop^{tree}", "-p", "develop", "-m", "remote only");
    await git("-C", remote, "update-ref", "refs/heads/develop", moved.stdout.trim());
    await expect(push("fix")).rejects.toMatchObject({ stderr: expect.stringContaining("Run git fetch publish") });
    await git("fetch", "-q", "publish");
    expect((await push("fix")).stdout).toContain("1 changed line(s)");
    // Two commits of its own are both judged.
    await git("switch", "-qc", "wide", "publish/develop");
    for (const lines of ["1\n", "1\n2\n"]) {
      await writeFile(join(repo, "wide.ts"), lines);
      await git("add", ".");
      await git("commit", "-qm", "a line");
    }
    await expect(push("wide")).rejects.toMatchObject({ stdout: expect.stringContaining("2 changed line(s)") });
    await git("switch", "-q", "main");
    const published = await execute("git", ["-C", remote, "rev-parse", "main"]);
    expect(published.stdout).toEqual((await git("rev-parse", "HEAD^")).stdout);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
