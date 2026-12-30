import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  LockStateModule,
  type LockDecodeContext,
  type LockStateResult,
} from "../../../domain/project-state/lock-state.js";
import {
  DesiredStateModule,
  type DesiredStateResult,
} from "../../../domain/project-state/desired-state.js";
import type { CatalogSnapshot } from "../../../domain/catalog/model.js";
import type {
  ProjectStateReader,
  SharedPolicy,
  StoredDesiredResult,
  StoredLockResult,
} from "../../../domain/project-state/store.js";
import {
  ReadonlyBytes,
  compareUtf8,
  relativePosixPath,
  type Diagnostic,
} from "../../../domain/shared/types.js";
import { errorMessage } from "../../../shared/error-message.js";
import { parseSafeYaml } from "../../../shared/safe-yaml.js";

const projectFile = "project.yaml";
const maximumLockBytes = 8 * 1024 * 1024;

export class NodeProjectStateStore implements ProjectStateReader {
  readonly #locks: LockStateModule;
  readonly #desired: DesiredStateModule;

  public constructor(locks = new LockStateModule(), desired = new DesiredStateModule()) {
    this.#locks = locks;
    this.#desired = desired;
  }

  public async loadDesired(
    root: string,
    catalog: CatalogSnapshot,
  ): Promise<StoredDesiredResult> {
    const stored = await readProjectFile(root, "project.yaml");
    if (stored.kind === "absent") return stored;
    if (stored.kind === "unsafe") return unsafeDesired(stored.evidence);
    const desired = this.#desired.evaluate({ kind: "yaml", source: stored.source }, catalog);
    if (desired.kind !== "ready") return desired;
    // Planning compares the scanned file to its original bytes. The digest identifies normalized intent.
    return Object.freeze({ ...desired, bytes: new ReadonlyBytes(Buffer.from(stored.source)) });
  }

  /**
   * Repositories below a directory whose policy has `scope: repositories` share it. There,
   * `.railguard/repositories/<repository directory name>.yaml` holds what changes for one of them.
   * A linked worktree without a file of its own uses the one named after its clone.
   */
  public async loadShared(root: string, catalog: CatalogSnapshot): Promise<SharedPolicy | null> {
    const sharing = await sharingDirectory(root);
    if (sharing === null) return null;
    const { nearer } = sharing;
    const directory = join(sharing.path, ".railguard", "repositories");
    const file = join(sharing.path, ".railguard", projectFile);
    const real = await realpath(root);
    const checkout = `${basename(real)}.yaml`;
    const clone = `${await cloneName(real) ?? basename(real)}.yaml`;
    const exceptionFile = join(directory, clone);
    if (sharing.policy.kind === "unsafe") return { directory, file, nearer, exceptionFile, desired: unsafeDesired(sharing.policy.evidence) };
    const { source } = sharing.policy;
    const desired = this.#desired.evaluate({ kind: "yaml", source }, catalog);
    let name = checkout;
    let own = await readStateFile(directory, name, process.getuid?.());
    if (own.kind === "absent" && clone !== checkout) own = await readStateFile(directory, name = clone, process.getuid?.());
    // An error in the folder's policy is not the exception's.
    if (own.kind === "absent" || desired.kind === "invalid") return { directory, file, nearer, exceptionFile, desired };
    return {
      directory, file, nearer, exceptionFile: join(directory, name), exception: join(directory, name),
      desired: own.kind === "unsafe" ? unsafeDesired(own.evidence)
        : this.#desired.evaluate({ kind: "yaml", source, exception: own.source }, catalog),
    };
  }

  public async loadLock(root: string, context: LockDecodeContext): Promise<StoredLockResult> {
    const stored = await readProjectFile(root, "lock.json");
    if (stored.kind === "absent") return stored;
    if (stored.kind === "unsafe") return unsafeLock(stored.evidence);
    return this.#locks.decode(stored.source, context);
  }
}

/**
 * The nearest directory above a repository that configures the repositories below it. One whose
 * policy cannot be read counts too, so that its checks stop instead of disappearing.
 */
export async function sharingDirectory(
  root: string,
): Promise<{
  readonly path: string;
  readonly policy: Exclude<StoredSource, { readonly kind: "absent" }>;
  readonly nearer: readonly string[];
} | null> {
  const nearer: string[] = [];
  for (let below = await realpath(root), path = dirname(below); path !== below; below = path, path = dirname(path)) {
    // A policy names commands to run, and a directory above the repository may be someone else's.
    const policy = await readStateFile(join(path, ".railguard"), projectFile, process.getuid?.());
    if (policy.kind === "unsafe" || (policy.kind === "ready" && sharesPolicy(policy.source))) return { path, policy, nearer };
    if (await lstat(join(path, ".git")).then(() => true, () => false)) nearer.push(path);
  }
  return null;
}

/** The directory name of the clone a linked worktree belongs to; null for any other checkout. */
async function cloneName(root: string): Promise<string | null> {
  const read = (path: string) => readFile(path, "utf8").catch(() => null);
  const link = /^gitdir: (.+)$/mu.exec(await read(join(root, ".git")) ?? "")?.[1];
  if (link === undefined) return null;
  const common = await read(join(resolve(root, link), "commondir"));
  if (common === null) return null;
  const directory = resolve(root, link, common.trim());
  return basename(directory) === ".git" ? basename(dirname(directory)) : basename(directory, ".git");
}

/** A policy that cannot be read counts as shared. */
export function sharesPolicy(source: string): boolean {
  const parsed = parseSafeYaml(source);
  return parsed.kind !== "ready" || parsed.value["scope"] !== undefined;
}

type StoredSource =
  | { readonly kind: "absent" }
  | { readonly kind: "unsafe"; readonly evidence: string }
  | { readonly kind: "ready"; readonly source: string };

async function readProjectFile(root: string, fileName: "project.yaml" | "lock.json"): Promise<StoredSource> {
  try {
    return await readStateFile(join(await realpath(root), ".railguard"), fileName);
  } catch (error) {
    return { kind: "unsafe", evidence: errorMessage(error) };
  }
}

async function readStateFile(stateDirectory: string, fileName: string, owner?: number): Promise<StoredSource> {
  let directoryStat;
  try {
    directoryStat = await lstat(stateDirectory);
  } catch (error) {
    return isNodeError(error, "ENOENT")
      ? Object.freeze({ kind: "absent" })
      : { kind: "unsafe", evidence: errorMessage(error) };
  }
  try {
    if (!directoryStat.isDirectory() || (await realpath(stateDirectory)) !== stateDirectory) {
      return { kind: "unsafe", evidence: `${basename(stateDirectory)} must be a real directory` };
    }
    if (owner !== undefined && directoryStat.uid !== owner) {
      return { kind: "unsafe", evidence: `${basename(stateDirectory)} must belong to the current user` };
    }
  } catch (error) {
    return { kind: "unsafe", evidence: errorMessage(error) };
  }

  let handle;
  try {
    handle = await open(join(stateDirectory, fileName), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    return isNodeError(error, "ENOENT")
      ? Object.freeze({ kind: "absent" })
      : { kind: "unsafe", evidence: errorMessage(error) };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximumLockBytes) {
      return { kind: "unsafe", evidence: `${fileName} must be a bounded regular file` };
    }
    return { kind: "ready", source: await handle.readFile("utf8") };
  } catch (error) {
    return { kind: "unsafe", evidence: errorMessage(error) };
  } finally {
    await handle.close();
  }
}

function unsafeLock(evidence: string): Extract<LockStateResult, { readonly kind: "invalid" }> {
  const diagnostic: Diagnostic = Object.freeze({
    code: "project-state.lock-path-unsafe",
    severity: "failed",
    phase: "project-state",
    subjects: Object.freeze([]),
    location: Object.freeze({ path: relativePosixPath(".railguard/lock.json") }),
    message: "The portable lock path is not a safe repository-local regular file.",
    evidence: Object.freeze([evidence].sort(compareUtf8)),
    impact: "The lock cannot be trusted for reconciliation.",
    action: "Replace the path with a regular project-local file and run status again.",
  });
  return Object.freeze({
    kind: "invalid",
    diagnostics: Object.freeze([diagnostic]) as readonly [Diagnostic],
  });
}

function unsafeDesired(
  evidence: string,
): Extract<DesiredStateResult, { readonly kind: "invalid" }> {
  const diagnostic: Diagnostic = Object.freeze({
    code: "project-state.desired-path-unsafe",
    severity: "failed",
    phase: "project-state",
    subjects: Object.freeze([]),
    location: Object.freeze({ path: relativePosixPath(".railguard/project.yaml") }),
    message: "The desired state path is not a safe repository-local regular file.",
    evidence: Object.freeze([evidence].sort(compareUtf8)),
    impact: "The desired state cannot be trusted for resolution.",
    action: "Replace the path with a regular project-local file and run scan again.",
  });
  return Object.freeze({
    kind: "invalid",
    diagnostics: Object.freeze([diagnostic]) as readonly [Diagnostic],
  });
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
