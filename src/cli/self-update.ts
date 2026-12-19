import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import installer from "../../install.sh";
import { engineVersion, releaseRepository } from "../application/engine-release.js";
import { compareVersions, refreshLatest } from "../application/engine-update.js";
import type { LatestRelease } from "../domain/engine/model.js";
import { posixShell } from "../adapters/platform/process/posix-shell.js";
import { CommandInputError } from "./command-runner.js";
import { changesLink, latestCacheFile } from "./engine-updates.js";

export interface SelfUpdateRequest {
  readonly check: boolean;
  /** An exact version to install instead of the latest release, which also allows going back. */
  readonly to: string | undefined;
}

export interface SelfUpdateContext {
  /** The installed railguard binary this process runs from, or null when it runs from a bundle. */
  readonly binary: string | null;
  readonly source: LatestRelease;
  readonly platform?: NodeJS.Platform;
}

/** The installed binary this process runs from: a Bun executable named railguard. */
export function installedBinary(): string | null {
  const bun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
  return bun && /^railguard(?:\.exe)?$/u.test(basename(process.execPath)) ? process.execPath : null;
}

/**
 * Replaces the railguard command with another release by running the install script it ships,
 * so the download, the checksum and the build provenance are verified exactly as a first install
 * verifies them. Repositories keep the version they pin; `railguard update` moves them.
 */
export async function runSelfUpdate(request: SelfUpdateRequest, context: SelfUpdateContext): Promise<number> {
  const { binary } = context;
  if (binary === null) {
    throw new CommandInputError(
      `self-update replaces an installed railguard binary, and this one runs from ${process.argv[1] ?? process.execPath}.`,
      `Install the binary with: curl -fsSL https://raw.githubusercontent.com/${releaseRepository}/main/install.sh | bash`,
    );
  }
  const current = engineVersion;
  const target = request.to ?? await refreshLatest(context.source, latestCacheFile(), Date.now);
  if (target === null) {
    process.stderr.write(
      `railguard: the latest release of ${releaseRepository} could not be determined; authenticate with gh auth login or pass --to <version>.\n`,
    );
    return 4;
  }
  const newer = compareVersions(target, current) > 0;
  if (request.check) {
    process.stdout.write(newer
      ? `Railguard ${target} is available; the railguard command is ${current}.\n`
      : `The railguard command ${current} is current.\n`);
    return newer ? 6 : 0;
  }
  if (request.to === undefined && !newer) {
    process.stdout.write(`The railguard command ${current} is current; nothing to update.\n`);
    return 0;
  }
  const platform = context.platform ?? process.platform;
  const scratch = await mkdtemp(join(tmpdir(), "railguard-self-update-"));
  try {
    const script = join(scratch, "install.sh");
    await writeFile(script, installer);
    const result = spawnSync(bash(platform), [script], {
      stdio: "inherit",
      env: {
        ...process.env,
        RAILGUARD_REPO: process.env.RAILGUARD_REPO ?? releaseRepository,
        RAILGUARD_VERSION: target,
        // Git Bash reads a Windows path with forward slashes.
        RAILGUARD_INSTALL_DIR: platform === "win32" ? dirname(binary).replaceAll("\\", "/") : dirname(binary),
      },
    });
    const installed = installedVersion(binary);
    if (result.status !== 0 || installed !== target) {
      process.stderr.write(`railguard: the railguard command was not updated; it is ${installed ?? current}.\n`);
      return result.status === 0 || result.status === null ? 1 : result.status;
    }
    if (target === current) {
      process.stdout.write(`\nThe railguard command ${target} was reinstalled.\n`);
    } else {
      const verb = newer ? "updated" : "moved back";
      process.stdout.write(`\nThe railguard command ${verb} from ${current} to ${target}.\n${changesLink(current, target)}`);
      process.stdout.write("Repositories keep the version they pin; move each one with railguard update --yes.\n");
    }
    return 0;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function installedVersion(binary: string): string | null {
  const result = spawnSync(binary, ["--version"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** install.sh needs bash; on Windows it is the bash.exe Git for Windows installs next to sh.exe. */
function bash(platform: NodeJS.Platform): string {
  if (platform !== "win32") return "bash";
  const candidate = join(dirname(posixShell(platform)), "bash.exe");
  return existsSync(candidate) ? candidate : "bash";
}
