import { completeStdout, type ProcessRunner } from "../../../domain/verification/checks.js";
import type { PolicyReview } from "../../../domain/project-state/store.js";
import { sharesPolicy } from "../state/project-state-store.js";

/**
 * Says why the policy a directory shares is not the one its own repository reviewed, or null when it is.
 *
 * The repositories it judges never show a change to it, so an edit there would loosen their checks with no
 * trace in any diff. `.railguard` must hold what is committed, and with a remote, what its default branch has.
 */
export class NodePolicyReview implements PolicyReview {
  public constructor(private readonly process: ProcessRunner) {}

  public async unreviewed(directory: string): Promise<string | null> {
    const committed = await this.#git(directory, ["rev-parse", "--verify", "--quiet", "HEAD:./.railguard"]);
    if (committed === null) return "It is not committed. Commit it in the Git repository of that directory.";
    const status = await this.#git(directory, [
      "status", "--porcelain", "--ignored", "--untracked-files=all", "--", ".railguard",
    ]);
    // Git omits the edits of a file it was told to skip.
    const flags = await this.#git(directory, ["ls-files", "-v", "--", ".railguard"]);
    if (status === null || flags === null) return "Git could not compare it with its last commit.";
    if (status !== "" || flags.split("\n").some(line => line !== "" && !line.startsWith("H "))) {
      return "It has changes that are not committed. Commit them, or restore .railguard there.";
    }
    const remote = await this.#remote(directory);
    if (remote === null) return null;
    const branch = await this.#defaultBranch(directory, remote);
    if (branch === null) return `The default branch of ${remote} is not available. Publish the policy there, or fetch it.`;
    // The same content counts as reviewed after a squash merge. An older reviewed version does too.
    if (await this.#git(directory, ["rev-parse", "--verify", "--quiet", `${branch}:./.railguard`]) === committed) return null;
    return await this.#pending(directory, branch);
  }

  public async withdrawn(directory: string): Promise<string | null> {
    if (await this.#shares(directory, "HEAD")) {
      return "It no longer says that it governs the repositories below, and that change is not committed. Commit it, or restore .railguard there.";
    }
    const remote = await this.#remote(directory);
    const branch = remote === null ? null : await this.#defaultBranch(directory, remote);
    return branch !== null && await this.#shares(directory, branch) ? await this.#pending(directory, branch) : null;
  }

  async #shares(directory: string, revision: string): Promise<boolean> {
    const policy = await this.#git(directory, ["show", `${revision}:./.railguard/project.yaml`]);
    return policy !== null && sharesPolicy(policy);
  }

  async #remote(directory: string): Promise<string | null> {
    const remotes = (await this.#git(directory, ["remote"]))?.split("\n").filter(Boolean) ?? [];
    return remotes.includes("origin") ? "origin" : remotes[0] ?? null;
  }

  async #defaultBranch(directory: string, remote: string): Promise<string | null> {
    const head = await this.#git(directory, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
    for (const branch of [head, `refs/remotes/${remote}/main`, `refs/remotes/${remote}/master`]) {
      if (branch !== null && await this.#git(directory, ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`]) !== null) return branch;
    }
    return null;
  }

  async #pending(directory: string, branch: string): Promise<string | null> {
    const pending = await this.#git(directory, ["log", "--format=%h", `${branch}..HEAD`, "--", ".railguard"]);
    return pending === "" ? null
      : `It has commits that ${branch.slice("refs/remotes/".length)} does not have. Merge them there and fetch, or restore .railguard.`;
  }

  async #git(directory: string, args: readonly string[]): Promise<string | null> {
    const result = await this.process.run("git", args, { cwd: directory, timeoutMs: 60_000 });
    return result.exitCode === 0 ? completeStdout(result, "Git output").trimEnd() : null;
  }
}
