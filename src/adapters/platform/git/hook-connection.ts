import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { completeStdout, type ProcessRunner } from "../../../domain/verification/checks.js";
import { sharingDirectory } from "../state/project-state-store.js";

/** What runs at each commit and push of a checkout. */
export type HookConnection =
  | { readonly kind: "disconnected" }
  /** The repository's own Railguard was already running there. */
  | { readonly kind: "own" }
  | { readonly kind: "connected"; readonly directory: string; readonly events: readonly string[] }
  | { readonly kind: "unavailable"; readonly reason: string };

export class NotACheckoutError extends TypeError {}

const settingsFile = "railguard-hooks";
const minimumGit = [2, 54] as const;

/**
 * Makes the commits and pushes of one checkout run its own Railguard, or without one, the Railguard
 * installed in a directory above it.
 *
 * The settings live in the checkout's own Git directory and its clone includes them only there, so the
 * clone and its other worktrees keep the hooks they have. Git 2.54 runs these besides any other hook, and
 * stops the commit when the hook they name is gone.
 */
export class HookConnections {
  public constructor(private readonly process: ProcessRunner) {}

  public async disconnect(path: string): Promise<HookConnection> {
    await this.#clear(await this.#locate(path));
    return { kind: "disconnected" };
  }

  public async connect(path: string): Promise<HookConnection> {
    const checkout = await this.#locate(path);
    // Connecting again leaves no setting the directory above no longer has.
    await this.#clear(checkout);
    // Hooks are local to a clone, and sync does not change the ones a clone shares with its worktrees.
    const own = await exists(join(checkout.root, ".railguard", "project.yaml"));
    if (own && await this.#runsItsOwn(checkout.root)) return { kind: "own" };
    const directory = own ? checkout.root : (await sharingDirectory(checkout.root))?.path;
    if (directory === undefined) {
      return { kind: "unavailable", reason: "no directory above it configures the repositories below. Run railguard init --repositories in the folder that holds them." };
    }
    const version = (await this.#git(checkout.root, ["version"]) ?? "").match(/(\d+)\.(\d+)/u);
    const [major, minor] = [Number(version?.[1] ?? 0), Number(version?.[2] ?? 0)];
    if (major < minimumGit[0] || (major === minimumGit[0] && minor < minimumGit[1])) {
      return { kind: "unavailable", reason: `it needs Git ${minimumGit.join(".")} or later. Run railguard check there before each commit.` };
    }
    const events: string[] = [];
    for (const event of ["pre-commit", "pre-push"]) {
      const hook = join(directory, ".railguard", "hooks", event);
      if (!await exists(hook)) continue;
      const command = `'${hook.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;
      await this.#set(checkout.root, ["--file", checkout.settings, `hook.railguard-${event}.event`, event]);
      await this.#set(checkout.root, ["--file", checkout.settings, `hook.railguard-${event}.command`, command]);
      events.push(event);
    }
    if (events.length === 0) {
      return { kind: "unavailable", reason: `Railguard in ${directory} has no Git hooks. Run railguard sync --yes there, or select a git-gate.` };
    }
    await this.#set(checkout.root, ["--local", `${checkout.section}.path`, checkout.include]);
    return { kind: "connected", directory, events };
  }

  /** The include names the settings relative to the clone's configuration, so the clone can move. */
  async #locate(path: string) {
    const root = await realpath(path);
    const [top, directory, common] = await Promise.all([
      this.#git(root, ["rev-parse", "--show-toplevel"]),
      this.#git(root, ["rev-parse", "--absolute-git-dir"]),
      this.#git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    ]);
    if (top === null || directory === null || common === null || await realpath(top) !== root) {
      throw new NotACheckoutError(`${path} is not the root of a Git checkout`);
    }
    const settings = join(directory, settingsFile);
    const name = basename(directory);
    if (basename(dirname(directory)) === "worktrees" && await realpath(dirname(dirname(directory))) === await realpath(common)) {
      return { root, settings, section: `includeIf.gitdir:./worktrees/${name}`, include: `worktrees/${name}/${settingsFile}` };
    }
    // This pattern matches a Git directory called .git, which the ones of linked worktrees are not.
    if (name === ".git") return { root, settings, section: "includeIf.gitdir:.git", include: settingsFile };
    throw new NotACheckoutError(`${path} is a submodule or has a separate Git directory, which connect does not support`);
  }

  async #clear(checkout: { readonly root: string; readonly settings: string; readonly section: string; readonly include: string }) {
    await rm(checkout.settings, { force: true });
    if (await this.#git(checkout.root, ["config", "--local", "--get", `${checkout.section}.path`]) === checkout.include) {
      await this.#set(checkout.root, ["--local", "--remove-section", checkout.section]);
    }
  }

  async #runsItsOwn(root: string): Promise<boolean> {
    const hook = await this.#git(root, ["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-commit"]);
    if (hook !== null && (await readFile(hook, "utf8").catch(() => "")).includes("railguard")) return true;
    return (await this.#git(root, ["config", "--get-regexp", "^hook\\..*\\.command$", "railguard"])) !== null;
  }

  async #set(root: string, args: readonly string[]): Promise<void> {
    const result = await this.process.run("git", ["config", ...args], { cwd: root, timeoutMs: 60_000 });
    if (result.exitCode !== 0) throw new Error(`Git could not write its configuration: ${(result.stderr ?? "").trim()}`);
  }

  async #git(root: string, args: readonly string[]): Promise<string | null> {
    const result = await this.process.run("git", args, { cwd: root, timeoutMs: 60_000 });
    return result.exitCode === 0 ? completeStdout(result, "Git output").trimEnd() : null;
  }
}

async function exists(path: string): Promise<boolean> {
  return await lstat(path).then(() => true, () => false);
}
