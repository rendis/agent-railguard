import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cli, engineVersion, goRepository } from "../helpers/cli.js";
import { sha256 } from "../../src/domain/shared/types.js";

// dist/cli.js is built once for the whole run by tests/global-setup.ts.
describe("production CLI contract: pinned engines", () => {
  it("lists the cached engines and removes only the requested ones with --yes", async () => {
    const cache = await mkdtemp(join(tmpdir(), "railguard-cli-versions-"));
    const environment = { XDG_CACHE_HOME: cache };
    try {
      expect(await cli(["versions"], environment)).toMatchObject({
        code: 0,
        stdout: `No Railguard engines are cached in ${join(cache, "railguard")}.\n`,
      });
      for (const version of ["0.1.2", "0.1.10"]) {
        await mkdir(join(cache, "railguard", version), { recursive: true });
        await writeFile(join(cache, "railguard", version, "railguard"), "engine");
      }
      await mkdir(join(cache, "railguard", "content"));
      await writeFile(join(cache, "railguard", "latest.json"), `${JSON.stringify({ checked_at: Date.now(), latest: "0.1.10" })}\n`);

      const listed = await cli(["versions"], environment);
      expect(listed.code, listed.stderr).toBe(0);
      expect(listed.stdout).toContain("  0.1.10      1 KB  latest\n  0.1.2       1 KB\n");
      expect(listed.stdout).not.toContain("content");

      const preview = await cli(["versions", "--remove", "0.1.2"], environment);
      expect(preview).toMatchObject({ code: 6, stdout: "Would remove 0.1.2 (1 KB). Run again with --yes to remove them.\n" });
      expect(await stat(join(cache, "railguard", "0.1.2"))).toBeTruthy();
      expect((await cli(["versions", "--remove", "0.1.3", "--yes"], environment)).code).toBe(2);
      expect((await cli(["versions", "--yes"], environment)).code).toBe(2);

      expect(await cli(["versions", "--remove", "0.1.2", "--yes"], environment)).toMatchObject({
        code: 0,
        stdout: "Removed 0.1.2 (1 KB).\n",
      });
      await expect(stat(join(cache, "railguard", "0.1.2"))).rejects.toThrow();
      expect(await stat(join(cache, "railguard", "0.1.10"))).toBeTruthy();
      expect(await stat(join(cache, "railguard", "content"))).toBeTruthy();
    } finally {
      await rm(cache, { recursive: true, force: true });
    }
  });

  it("updates a repository to another release and runs every command with its pinned engine", async () => {
    const repository = await goRepository("engine-update");
    const workspace = await mkdtemp(join(tmpdir(), "railguard-cli-update-"));
    try {
      const init = await cli(["init", "--add", "verification-profile:go-quality", "--harness", "codex", "--yes", "--cwd", repository.root]);
      expect(init.code, init.stderr).toBe(0);
      const launcher = join(repository.root, ".railguard/bin/railguard");
      const pinned = await readFile(launcher, "utf8");
      expect(pinned).toContain(`version=${engineVersion}\n`);

      const release = join(workspace, "release");
      const asset = `railguard-${process.platform}-${process.arch}`;
      // Like a real engine, sync --yes rewrites the launcher with its own version.
      const engine = [
        "#!/bin/sh",
        'if [ "$1" = --version ]; then echo 9.9.9; exit 0; fi',
        'echo "engine 9.9.9 ran $*"',
        'if [ "$1 $2" = "sync --yes" ]; then',
        '  sed "s/^version=.*/version=9.9.9/" "$4/.railguard/bin/railguard" > "$4/.railguard/bin/next" \\',
        '    && cat "$4/.railguard/bin/next" > "$4/.railguard/bin/railguard" && rm "$4/.railguard/bin/next"',
        "fi",
        "",
      ].join("\n");
      await mkdir(release);
      await writeFile(join(release, asset), engine);
      await writeFile(join(release, "SHA256SUMS"), `${sha256(engine).slice("sha256:".length)}  ${asset}\n`);
      const environment = { XDG_CACHE_HOME: join(workspace, "cache"), RAILGUARD_DOWNLOAD_URL: `file://${release}` };

      const check = await cli(["update", "--check", "--to", "9.9.9", "--cwd", repository.root], environment);
      expect(check).toMatchObject({ code: 6, stdout: `Railguard 9.9.9 is available; this repository runs ${engineVersion}.\n` });

      const plan = await cli(["update", "--plan-only", "--to", "9.9.9", "--cwd", repository.root], environment);
      expect(plan.code, plan.stderr).toBe(0);
      expect(plan.stdout).toBe([
        `engine 9.9.9 ran sync --plan-only --cwd ${repository.root} --format text`,
        "",
        `Plan only: this repository would move from Railguard ${engineVersion} to 9.9.9; nothing was applied.`,
        `Changes: https://github.com/rendis/agent-railguard/compare/v${engineVersion}...v9.9.9`,
        "",
      ].join("\n"));
      expect(await readFile(launcher, "utf8")).toBe(pinned);

      const update = await cli(["update", "--yes", "--to", "9.9.9", "--cwd", repository.root], environment);
      expect(update.code, update.stderr).toBe(0);
      expect(update.stdout).toBe([
        `engine 9.9.9 ran sync --yes --cwd ${repository.root} --format text`,
        "",
        `Railguard updated from ${engineVersion} to 9.9.9.`,
        `Changes: https://github.com/rendis/agent-railguard/compare/v${engineVersion}...v9.9.9`,
        "",
      ].join("\n"));
      expect(await readFile(launcher, "utf8")).toBe(pinned.replace(`version=${engineVersion}`, "version=9.9.9"));
      const delegated = await cli(["status", "--cwd", repository.root], environment);
      expect(delegated).toMatchObject({ code: 0, stdout: `engine 9.9.9 ran status --cwd ${repository.root}\n` });
      const subdirectory = join(repository.root, "internal");
      await mkdir(subdirectory);
      const nested = await cli(["status", "--cwd", subdirectory], environment);
      expect(nested).toMatchObject({ code: 0, stdout: `engine 9.9.9 ran status --cwd ${subdirectory}\n` });
      const unobtainable = await cli(["update", "--check", "--to", "9.9.10", "--cwd", repository.root], {
        ...environment,
        RAILGUARD_DOWNLOAD_URL: `file://${workspace}/missing`,
      });
      expect(unobtainable).toMatchObject({ code: 6, stdout: "Railguard 9.9.10 is available; this repository runs 9.9.9.\n" });
      for (const command of ["issue", "scan"]) {
        const retired = await cli([command, "--cwd", repository.root], environment);
        expect(retired).toMatchObject({ code: 2, stdout: "" });
      }
      await writeFile(launcher, pinned);

      await mkdir(join(workspace, "cache", "railguard"), { recursive: true });
      await writeFile(join(workspace, "cache", "railguard", "latest.json"), JSON.stringify({ checked_at: Date.now(), latest: "9.9.9" }));
      const notified = await cli(["status", "--cwd", repository.root, "--format", "json"], { ...environment, RAILGUARD_NO_UPDATE_CHECK: "", CI: "" });
      expect(notified.stderr).toContain(`railguard: Railguard 9.9.9 is available; this repository runs ${engineVersion}.`);
      expect(JSON.parse(notified.stdout)).toMatchObject({ command: "status" });
      const quietInCi = await cli(["status", "--cwd", repository.root], { ...environment, RAILGUARD_NO_UPDATE_CHECK: "", CI: "true" });
      expect(quietInCi.stderr).not.toContain("is available");
    } finally {
      await Promise.all([repository.cleanup(), rm(workspace, { recursive: true, force: true })]);
    }
  }, 60_000);

  it("rejects an update outside a configured repository or to a malformed version", async () => {
    const repository = await goRepository("update-input");
    try {
      const unconfigured = await cli(["update", "--yes", "--to", "1.0.0", "--cwd", repository.root]);
      expect(unconfigured.code).toBe(2);
      // Its own next step replaces the generic advice to correct the input, which is not wrong.
      expect(unconfigured.stderr).toBe(
        `This directory is not configured by Railguard: ${repository.root} has no .railguard/project.yaml.\n` +
        "Run railguard update --yes from the root of a repository that uses Railguard. To update the railguard command itself, run: railguard self-update\n",
      );
      const malformed = await cli(["update", "--yes", "--to", "latest", "--cwd", repository.root]);
      expect(malformed.stderr).toContain("correct the input");
      expect((await cli(["update", "--yes", "--to", "latest", "--cwd", repository.root])).code).toBe(2);
    } finally {
      await repository.cleanup();
    }
  });

  it("says what each option does when update or sync does not get exactly one", async () => {
    const options = "--check says whether there is something to update, --plan-only shows the changes and --yes applies them.";
    const selfUpdate = "To update the railguard command itself, run: railguard self-update";
    const update = await cli(["update"]);
    expect(update).toMatchObject({ code: 2, stdout: "" });
    expect(update.stderr).toBe(`update needs exactly one of --check, --plan-only or --yes.\n${options} ${selfUpdate}\n`);
    expect((await cli(["update", "--check", "--yes"])).stderr).toBe(update.stderr);
    const sync = await cli(["sync"]);
    expect(sync.code).toBe(2);
    expect(sync.stdout).toContain("sync needs exactly one of --check, --plan-only or --yes.");
    expect(sync.stdout).toContain(options);
  });
});
