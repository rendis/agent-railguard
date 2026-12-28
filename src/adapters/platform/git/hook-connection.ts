import { randomUUID } from "node:crypto";
import { lstat, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { completeStdout, type ProcessRunner } from "../../../domain/verification/checks.js";
import { sharingDirectory } from "../state/project-state-store.js";

/** What runs at each commit and push of a checkout. */
export type HookConnection =
  | { readonly kind: "disconnected" }
  /** The repository's own Railguard was already running there. */
  | { readonly kind: "own" }
  | { readonly kind: "connected"; readonly directory: string; readonly events: readonly string[] }
  /** `unsupported` when the configuration asks for the hooks and this Git cannot run them. */
  | { readonly kind: "unavailable"; readonly reason: string; readonly unsupported?: true };

export class NotACheckoutError extends TypeError {}

interface Checkout {
  readonly root: string;
  readonly settings: string;
  readonly key: string;
  readonly include: string;
}

const settingsFile = "railguard-hooks";
const hookEvents = ["pre-commit", "pre-push"] as const;
const minimumGit = [2, 54] as const;

/**
 * Makes the commits and pushes of one checkout run its own Railguard, or without one, the Railguard
 * installed in a directory above it.
 *
 * The settings live in the checkout's own Git directory and its clone includes them only there, so the
 * clone and its other worktrees keep the hooks they have. Git 2.54 runs these besides any other hook, and
 * stops the commit when the hook they name is gone. An error leaves the connection there was: the new
 * settings replace the old ones in one step, and only the include that names them is ever changed.
 */
export class HookConnections {
  public constructor(private readonly process: ProcessRunner) {}

  public async disconnect(path: string): Promise<HookConnection> {
    await this.#clear(await this.#locate(path));
    return { kind: "disconnected" };
  }

  public async isConnected(path: string): Promise<boolean> {
    return await this.#includes(await this.#locate(path));
  }

  public async connect(path: string): Promise<HookConnection> {
    const checkout = await this.#locate(path);
    const own = await exists(join(checkout.root, ".railguard", "project.yaml"));
    // Hooks are local to a clone, and sync does not change the ones a clone shares with its worktrees.
    if (own && await this.#runsItsOwn(checkout.root)) return await this.#without(checkout, { kind: "own" });
    const directory = own ? checkout.root : (await sharingDirectory(checkout.root))?.path;
    if (directory === undefined) {
      return await this.#without(checkout, { kind: "unavailable", reason: "no directory above it configures the repositories below. Run railguard init --repositories in the folder that holds them." });
    }
    const hooks: { readonly event: string; readonly command: string }[] = [];
    for (const event of hookEvents) {
      const hook = join(directory, ".railguard", "hooks", event);
      if (await exists(hook)) hooks.push({ event, command: `'${hook.replaceAll("\\", "/").replaceAll("'", "'\\''")}'` });
    }
    if (hooks.length === 0) {
      return await this.#without(checkout, { kind: "unavailable", reason: `Railguard in ${directory} has no Git hooks. Run railguard sync --yes there, or select a git-gate.` });
    }
    const version = (await this.#git(checkout.root, ["version"]) ?? "").match(/(\d+)\.(\d+)/u);
    const [major, minor] = [Number(version?.[1] ?? 0), Number(version?.[2] ?? 0)];
    if (major < minimumGit[0] || (major === minimumGit[0] && minor < minimumGit[1])) {
      return { kind: "unavailable", unsupported: true, reason: `it needs Git ${minimumGit.join(".")} or later. Run railguard check there before each commit.` };
    }
    const next = `${checkout.settings}.${randomUUID()}`;
    try {
      for (const { event, command } of hooks) {
        await this.#set(checkout.root, ["--file", next, `hook.railguard-${event}.event`, event]);
        await this.#set(checkout.root, ["--file", next, `hook.railguard-${event}.command`, command]);
      }
      await rename(next, checkout.settings);
    } finally {
      await rm(next, { force: true });
    }
    if (!await this.#includes(checkout)) await this.#set(checkout.root, ["--local", "--add", checkout.key, checkout.include]);
    return { kind: "connected", directory, events: hooks.map(({ event }) => event) };
  }

  /** The include names the settings relative to the clone's configuration, so the clone can move. */
  async #locate(path: string): Promise<Checkout> {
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
      return { root, settings, key: `includeIf.gitdir:./worktrees/${name}.path`, include: `worktrees/${name}/${settingsFile}` };
    }
    // This pattern matches a Git directory called .git, which the ones of linked worktrees are not.
    if (name === ".git") return { root, settings, key: "includeIf.gitdir:.git.path", include: settingsFile };
    throw new NotACheckoutError(`${path} is a submodule or has a separate Git directory, which connect does not support`);
  }

  /** The same condition can include other files, which are the user's. */
  async #includes(checkout: Checkout): Promise<boolean> {
    return (await this.#git(checkout.root, ["config", "--local", "--get-all", checkout.key]))?.split("\n").includes(checkout.include) ?? false;
  }

  async #clear(checkout: Checkout): Promise<void> {
    if (!await this.#includes(checkout)) return;
    await this.#set(checkout.root, ["--local", "--fixed-value", "--unset-all", checkout.key, checkout.include]);
    await rm(checkout.settings, { force: true });
  }

  async #without(checkout: Checkout, connection: HookConnection): Promise<HookConnection> {
    await this.#clear(checkout);
    return connection;
  }

  /** Any other hook that mentions Railguard may not run it, and checking twice is better than not at all. */
  async #runsItsOwn(root: string): Promise<boolean> {
    const hooks = await this.#git(root, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"]);
    const own = await realpath(join(root, ".railguard", "hooks")).catch(() => null);
    if (hooks === null || own === null || await realpath(hooks).catch(() => null) !== own) return false;
    return (await Promise.all(hookEvents.map((event) => exists(join(own, event))))).includes(true);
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
