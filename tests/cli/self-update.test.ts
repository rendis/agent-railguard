import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { engineVersion } from "../../src/application/engine-release.js";
import { CommandInputError } from "../../src/cli/command-runner.js";
import { runSelfUpdate } from "../../src/cli/self-update.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/** The asset name install.sh derives from uname on this machine. */
function asset(): string {
  const os = { darwin: "darwin", linux: "linux" }[execFileSync("uname", ["-s"], { encoding: "utf8" }).trim().toLowerCase()];
  const arch = /arm64|aarch64/u.test(execFileSync("uname", ["-m"], { encoding: "utf8" })) ? "arm64" : "x64";
  return `railguard-${os}-${arch}`;
}

/**
 * An installed railguard at `version` and a local release of `released` whose binary prints its
 * version, with the SHA256SUMS install.sh verifies. Output is captured, not printed.
 */
async function setup(version: string, released: string, checksum?: string) {
  const root = await mkdtemp(join(tmpdir(), "railguard-self-update-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const release = join(root, "release");
  await mkdir(bin);
  await mkdir(release);
  const binary = join(bin, "railguard");
  await writeFile(binary, `#!/bin/sh\necho ${version}\n`);
  await chmod(binary, 0o755);
  const body = `#!/bin/sh\necho ${released}\n`;
  await writeFile(join(release, asset()), body);
  await writeFile(join(release, "SHA256SUMS"), `${checksum ?? createHash("sha256").update(body).digest("hex")}  ${asset()}\n`);
  vi.stubEnv("RAILGUARD_DOWNLOAD_URL", `file://${release}`);
  vi.stubEnv("XDG_CACHE_HOME", join(root, "cache"));
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr.push(String(chunk)); return true; });
  return { root, bin, binary, stdout: () => stdout.join(""), stderr: () => stderr.join("") };
}

const latest = (version: string | null) => ({ latest: async () => version });

describe("railguard self-update", () => {
  it("replaces the installed binary with the latest release through the install script it ships", async () => {
    const { bin, binary, stdout } = await setup(engineVersion, "99.0.0");

    expect(await runSelfUpdate({ check: false, to: undefined }, { binary, source: latest("99.0.0") })).toBe(0);
    expect(execFileSync(binary, ["--version"], { encoding: "utf8" }).trim()).toBe("99.0.0");
    expect(stdout()).toContain(
      `The railguard command updated from ${engineVersion} to 99.0.0.\n` +
      `Changes: https://github.com/rendis/agent-railguard/compare/v${engineVersion}...v99.0.0\n` +
      "Repositories keep the version they pin; move each one with railguard update --yes.\n",
    );
    expect((await readdir(bin)).sort()).toEqual(["railguard"]);
  });

  it("goes back to an exact release with --to", async () => {
    const { binary, stdout } = await setup(engineVersion, "0.0.1");

    expect(await runSelfUpdate({ check: false, to: "0.0.1" }, { binary, source: latest(null) })).toBe(0);
    expect(stdout()).toContain(`The railguard command moved back from ${engineVersion} to 0.0.1.\n`);
  });

  it("keeps the binary and fails when the download does not verify", async () => {
    const { binary, stderr } = await setup(engineVersion, "99.0.0", "0".repeat(64));

    expect(await runSelfUpdate({ check: false, to: undefined }, { binary, source: latest("99.0.0") })).toBe(1);
    expect(await readFile(binary, "utf8")).toBe(`#!/bin/sh\necho ${engineVersion}\n`);
    expect(stderr()).toContain(`railguard: the railguard command was not updated; it is ${engineVersion}.\n`);
  });

  it("reports a newer release with --check and changes nothing when current", async () => {
    const { binary, stdout } = await setup(engineVersion, "99.0.0");

    expect(await runSelfUpdate({ check: true, to: undefined }, { binary, source: latest("99.0.0") })).toBe(6);
    expect(await runSelfUpdate({ check: true, to: undefined }, { binary, source: latest(engineVersion) })).toBe(0);
    expect(await runSelfUpdate({ check: false, to: undefined }, { binary, source: latest(engineVersion) })).toBe(0);
    expect(stdout()).toBe(
      `Railguard 99.0.0 is available; the railguard command is ${engineVersion}.\n` +
      `The railguard command ${engineVersion} is current.\n` +
      `The railguard command ${engineVersion} is current; nothing to update.\n`,
    );
    expect(await readFile(binary, "utf8")).toBe(`#!/bin/sh\necho ${engineVersion}\n`);
  });

  it("says when the latest release cannot be determined", async () => {
    const { binary, stderr } = await setup(engineVersion, "99.0.0");

    expect(await runSelfUpdate({ check: false, to: undefined }, { binary, source: latest(null) })).toBe(4);
    expect(stderr()).toContain("the latest release of rendis/agent-railguard could not be determined");
  });

  it("refuses to run outside an installed binary and names the installer", async () => {
    await expect(runSelfUpdate({ check: false, to: undefined }, { binary: null, source: latest("99.0.0") }))
      .rejects.toThrow(CommandInputError);
  });
});
