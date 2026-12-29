import { mkdirSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  AddedLines,
  completeStdout,
  TruncatedOutputError,
  type ChangedLines,
  type ChangeSet,
  type ChangeSetReader,
  type CheckOutcome,
  type CheckProvider,
  type CheckRequest,
  type FullCheck,
  type ProcessRunner,
} from "../../domain/verification/checks.js";
import type { PinnedTool, ToolLocator } from "../platform/tools/pinned-tool.js";

const betterleaksRelease = "https://github.com/betterleaks/betterleaks/releases/download/v2.0.3";

/** Betterleaks 2.0.3 as published in its GitHub release, with the digests of every platform. */
export const betterleaks: PinnedTool = Object.freeze({
  name: "betterleaks",
  version: "2.0.3",
  releaseUrl: betterleaksRelease,
  assets: Object.freeze({
    "darwin-arm64": {
      archive: "betterleaks_2.0.3_darwin_arm64.tar.gz",
      archiveSha256: "66b4ee570aeb0a8183503c89f39c5f619a526756ddc07ceaf67e7903754b7fce",
      executableSha256: "1da6e503b2355f256c781cbaf74ddc9afb92413acf8c6123710b77b7af324474",
    },
    "darwin-x64": {
      archive: "betterleaks_2.0.3_darwin_x64.tar.gz",
      archiveSha256: "3a6dd8b2ccef0d6afedb5cffa32b5fcdafd19dda249f4df6a7366ab3f3c364a4",
      executableSha256: "44f29b65d05e2c246322cbe9aa7ee6397719f9e91a3d90155387f716f1a558a5",
    },
    "linux-arm64": {
      archive: "betterleaks_2.0.3_linux_arm64.tar.gz",
      archiveSha256: "8790663ed57553f56aa8b750773c745fc900a5bf88055a224317fea37f096927",
      executableSha256: "1f1b00e5a4088d0a931f84ed1e784d78299ad736fcecdf45ac83e201bf0db204",
    },
    "linux-x64": {
      archive: "betterleaks_2.0.3_linux_x64.tar.gz",
      archiveSha256: "08300905d9c526a19712779ba05084a734ed9fdcc633da72a8ec4a708a6ba2ac",
      executableSha256: "180e4c18aa5f556b4b8e25c900840370bced8b6775105de9b84b20ef7f96b171",
    },
    "windows-arm64": {
      archive: "betterleaks_2.0.3_windows_arm64.zip",
      archiveSha256: "c53585ba82ebcf6e04a02e9e0fa79b9742038c8d64d0449659c2ab3559aa95be",
      executableSha256: "e4bcab82a972df1ec9cfebe3117ff4f3a64ede2dcb215574d7799dfbdc03c273",
    },
    "windows-x64": {
      archive: "betterleaks_2.0.3_windows_x64.zip",
      archiveSha256: "16a54819cfa171e42f71ff2814ae88c4bd6d29761b53d2c62b0d0b50f059b2f6",
      executableSha256: "9eb36b93bae80b4b8da45aae107b036837a08e8f2cf2ca9cca517ebb82fdeaf1",
    },
  }),
});

/** Rules and exceptions a repository may keep on its default branch. */
const configFile = ".betterleaks.toml";
const ignoreFile = ".betterleaksignore";
const defaultConfig = "[extend]\nuseDefault = true\n";
const pathsPerScan = 200;
const maxPolicyBytes = 8 * 1024 * 1024;
const scanTimeoutMs = 600_000;

interface Finding {
  readonly rule_id: string;
  readonly match: { readonly fingerprint: string };
  readonly location: { readonly path: string; readonly start_line: number; readonly end_line: number };
}

interface Report {
  readonly findings: readonly Finding[];
  readonly scan: { readonly state: string };
}

/**
 * Finds secrets a change would expose, with a pinned Betterleaks that runs locally: live
 * validation stays off and the report never holds a secret value.
 */
export class SecretCheckProvider implements CheckProvider {
  public readonly kinds = ["secret-exposure"] as const;

  public constructor(
    private readonly process: ProcessRunner,
    private readonly changeSets: ChangeSetReader,
    private readonly tools: ToolLocator,
  ) {
  }

  public full(): FullCheck {
    return { kind: "skipped", reason: "Judges a change; run with --changed" };
  }

  public async run(kind: string, request: CheckRequest): Promise<CheckOutcome> {
    if (kind !== "secret-exposure") {
      return { status: "unavailable", summary: `Unknown secret check kind ${kind}`, details: [] };
    }
    const tool = await this.tools.locate(betterleaks, request.signal);
    if ("unavailable" in tool) {
      return { status: "unavailable", summary: `Betterleaks ${betterleaks.version} is not available`, details: [tool.unavailable] };
    }
    try {
      return await this.#scan(request, request.changes, tool.path);
    } catch (error) {
      if (error instanceof TruncatedOutputError) return scanFailed(error.message);
      throw error;
    }
  }

  async #scan(request: CheckRequest, scope: ChangeSet, executable: string): Promise<CheckOutcome> {
    const root = request.repositoryRoot;
    const work = await mkdtemp(join(tmpdir(), "railguard-secrets-"));
    try {
      const options = await this.#options(request, scope.base, work);
      if ("error" in options) return scanFailed(options.error);
      const findings: string[] = [];
      const head = scope.head ?? (scope.base === null ? null : "HEAD");
      if (head !== null && head !== scope.base) {
        const committed = await this.#committed(executable, root, scope.base, head, options, work, request.signal);
        if ("error" in committed) return scanFailed(committed.error);
        findings.push(...committed.findings);
      }
      // A push sends only commits. Local checks also judge pending edits, relative to HEAD.
      const pending = scope.push ? new Map<string, ChangedLines>()
        : head === scope.base ? scope.files
        : (await this.changeSets.read(root, "HEAD", { staged: scope.staged })).files;
      const scanRoot = scope.staged ? await this.#stagedCopy(root, [...pending.keys()], join(work, "staged")) : root;
      const paths = await regularFiles(scanRoot, [...pending.keys()]);
      for (let start = 0; start < paths.length; start += pathsPerScan) {
        const chunk = paths.slice(start, start + pathsPerScan);
        const uncommitted = await this.#betterleaks(executable, scanRoot, ["fs", ...options, "--", ...chunk], request.signal);
        if ("error" in uncommitted) return scanFailed(uncommitted.error);
        for (const finding of uncommitted.findings) {
          const file = finding.location.path.replaceAll("\\", "/");
          if (!touchesChangedLines(pending.get(file), finding)) continue;
          findings.push(`${file}:${finding.location.start_line}: ${finding.rule_id}, not committed (fingerprint ${finding.match.fingerprint})`);
        }
      }
      if (findings.length === 0) return { status: "passed", summary: "No secret in the change", details: [] };
      return {
        status: "failed",
        summary: `${findings.length} secret(s) exposed by the change`,
        details: [
          ...findings,
          "Remove each secret instead of hiding it: read it from the environment or from a file Git ignores, and rewrite every commit that holds one (git commit --amend or git rebase) before pushing. Treat a real credential as exposed and rotate it.",
          "A false positive is accepted by its fingerprint, on a line of .betterleaksignore on the default branch; exceptions changed on this branch take effect only once they reach the base.",
        ],
      };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** Writes the staged content of `paths` under `target`, so the scan sees what the commit will hold. */
  async #stagedCopy(root: string, paths: readonly string[], target: string): Promise<string> {
    await mkdir(target);
    for (const path of paths) {
      if (path.split("/").some((segment) => segment === ".." || segment === "")) continue;
      const content = await this.changeSets.content(root, path, true);
      if (content === null) continue;
      await mkdir(dirname(join(target, path)), { recursive: true });
      await writeFile(join(target, path), content);
    }
    return target;
  }

  /**
   * Secrets the branch's commits add. Betterleaks' own `git` mode reads the same `git log -p -U0`
   * but isolates Git's configuration with `GIT_CONFIG_GLOBAL=NUL`, which Git for Windows 2.55
   * rejects. Each commit's added lines are written at their line numbers into a file under
   * `<commit>/<path>` and scanned as files instead, which works the same on every platform.
   */
  async #committed(
    executable: string,
    root: string,
    base: string | null,
    head: string,
    options: readonly string[],
    work: string,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly findings: readonly string[] } | { readonly error: string }> {
    // Classify text using Git's defaults. An attribute in this branch, or a lower
    // core.bigFileThreshold in this clone, could otherwise hide text. Closed stdin gives Git an empty tree in
    // the repository's object format, without writing an object.
    const run = { cwd: root, timeoutMs: scanTimeoutMs, ...(signal === undefined ? {} : { signal }) };
    const tree = await this.process.run("git", ["hash-object", "-t", "tree", "--stdin"], run);
    if (tree.exitCode !== 0 || !tree.stdout?.trim()) return { error: "Cannot resolve the empty Git tree" };
    // Traverse all parents. A first-parent diff would also report unchanged content
    // imported from the base, and would repeat the findings of merged branches.
    const range = base === null ? head : `${base}..${head}`;
    const history = join(work, "history");
    const paths: string[] = [];
    let commit: { readonly id: string; readonly added: AddedLines } | null = null;
    let parentless = false;
    // Written before Git's next output is read, so only one commit's added text is in memory.
    const write = () => {
      if (commit === null) return;
      for (const [path, lines] of commit.added.files) {
        if (!lines.size) continue;
        if (path.split("/").some((segment) => segment === ".." || segment === "")) continue;
        // A spread of every line number overflows the stack on a file with a very large addition.
        let last = 0;
        for (const line of lines.keys()) last = Math.max(last, line);
        const text = Array.from({ length: last }, (_, index) => lines.get(index + 1) ?? "");
        mkdirSync(dirname(join(history, commit.id, path)), { recursive: true });
        writeFileSync(join(history, commit.id, path), `${text.join("\n")}\n`);
        paths.push(`${commit.id}/${path}`);
      }
    };
    const log = await this.process.run(
      "git",
      [`--attr-source=${tree.stdout.trim()}`, "-c", "core.quotePath=true", "-c", "core.bigFileThreshold=512m", "log", "-p", "--root", "--unified=0", "--diff-merges=combined",
        "--no-renames", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/",
        "--no-color", "--no-notes", "--format=%x00%H %P", range, "--"],
      {
        ...run,
        onLine: (line) => {
          if (!line.startsWith("\0")) {
            commit?.added.read(line);
            return;
          }
          write();
          const header = /^\0([0-9a-f]{40}|[0-9a-f]{64}) (.*)$/u.exec(line);
          if (!header?.[1]) throw new Error("Malformed Git commit header");
          if (!header[2]) parentless = true;
          commit = { id: header[1], added: new AddedLines() };
        },
      },
    );
    if (log.exitCode === 129) return { error: "Update Git to a release supporting --attr-source and --diff-merges=combined." };
    if (log.exitCode !== 0) return { error: log.stderr.trim() || "git log failed" };
    write();
    // Git presents shallow boundaries as root commits. Missing parents would
    // otherwise leave part of the outgoing history unchecked.
    if (parentless) {
      const shallow = await this.process.run("git", ["rev-parse", "--is-shallow-repository"], run);
      if (shallow.exitCode !== 0 || shallow.stdout?.trim() !== "false") {
        return { error: "Cannot scan all commits at a shallow boundary. Fetch the complete history first." };
      }
    }
    const findings: string[] = [];
    for (let start = 0; start < paths.length; start += pathsPerScan) {
      const chunk = paths.slice(start, start + pathsPerScan);
      const scanned = await this.#betterleaks(executable, history, ["fs", ...options, "--", ...chunk], signal);
      if ("error" in scanned) return scanned;
      for (const finding of scanned.findings) {
        const file = finding.location.path.replaceAll("\\", "/");
        const separator = file.indexOf("/");
        const commit = file.slice(0, separator);
        const path = file.slice(separator + 1);
        findings.push(`${path}:${finding.location.start_line}: ${finding.rule_id} in commit ${commit.slice(0, 12)} (fingerprint ${finding.match.fingerprint})`);
      }
    }
    return { findings };
  }

  /**
   * Flags shared by every scan. The configuration and ignore list come from the base, so a change
   * cannot exempt itself; inline allow comments are ignored for the same reason. Every file and
   * network option is explicit, because Betterleaks also reads them from the environment.
   */
  async #options(request: CheckRequest, base: string | null, work: string): Promise<readonly string[] | { readonly error: string }> {
    const root = request.repositoryRoot;
    const policy = await this.#atBase(root, base, configFile);
    if ("error" in policy) return policy;
    if (policy.content === null) {
      const former = await this.#atBase(root, base, ".gitleaks.toml");
      if ("error" in former) return former;
      // The change that moves them has to pass, and the default rules judge it.
      if (former.content !== null && await this.#keeps(request, ".gitleaks.toml")) {
        return { error: `Betterleaks 2 does not read .gitleaks.toml. Move its rules to ${configFile}, or keep only the default ones there: [extend] useDefault = true.` };
      }
    }
    const ignore = await this.#atBase(root, base, ignoreFile);
    if ("error" in ignore) return ignore;
    const config = join(work, "config.toml");
    const ignored = join(work, "ignore");
    await writeFile(config, policy.content ?? defaultConfig);
    await writeFile(ignored, ignore.content ?? "");
    return [
      "--config", config,
      "--ignore-file", ignored,
      "--no-allow-signatures",
      "--validate=false",
      "--analyze=false",
      // Generic guesses such as generic-password are low. In code they are mostly test values. The
      // notes of a folder that governs repositories are where a real one gets pasted.
      "--confidence", request.governsRepositories === true ? "low" : "medium",
      "--redact",
      "--silent",
      "--no-color",
      "--log-level", "error",
      "--output", "-",
      "--exit-code", "0",
    ];
  }

  async #keeps({ repositoryRoot, changes }: CheckRequest, name: string): Promise<boolean> {
    const content = changes.push ? await this.changeSets.show(repositoryRoot, changes.head ?? "HEAD", name, maxPolicyBytes)
      : await this.changeSets.content(repositoryRoot, name, changes.staged);
    return content !== null;
  }

  async #atBase(root: string, base: string | null, name: string): Promise<{ readonly content: string | null } | { readonly error: string }> {
    if (base === null) return { content: null };
    try {
      return { content: await this.changeSets.show(root, base, name, maxPolicyBytes) };
    } catch {
      return { error: `Cannot read ${name} at ${base.slice(0, 12)}. Check that its Git blob is available and at most ${maxPolicyBytes / 1024 / 1024} MiB.` };
    }
  }

  async #betterleaks(
    executable: string,
    root: string,
    args: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<{ readonly findings: readonly Finding[] } | { readonly error: string }> {
    const result = await this.process.run(executable, args, {
      cwd: root,
      timeoutMs: scanTimeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });
    if (result.timedOut) return { error: `Betterleaks did not finish within ${scanTimeoutMs / 60_000} minutes` };
    if (result.exitCode !== 0) return { error: result.stderr.trim() || `Betterleaks exited with ${result.exitCode}` };
    const output = completeStdout(result, "The Betterleaks report");
    try {
      const { findings, scan } = JSON.parse(output) as Report;
      if (scan.state !== "complete") return { error: result.stderr.trim() || "Betterleaks did not finish the scan" };
      return { findings };
    } catch {
      return { error: "Betterleaks did not produce a JSON report" };
    }
  }
}

/** A multi-line secret counts when any of its lines changed. */
function touchesChangedLines(lines: ChangedLines | undefined, finding: Finding): boolean {
  if (lines === undefined) return false;
  if (lines === "all") return true;
  const { start_line: first, end_line: last } = finding.location;
  for (let line = first; line <= Math.max(first, last); line += 1) {
    if (lines.has(line)) return true;
  }
  return false;
}

/** Regular files only: a directory such as a submodule would be scanned whole. */
async function regularFiles(root: string, paths: readonly string[]): Promise<readonly string[]> {
  const files: string[] = [];
  for (const path of [...paths].sort()) {
    try {
      if ((await lstat(join(root, path))).isFile()) files.push(path);
    } catch {
      // Removed since the change was read.
    }
  }
  return files;
}

function scanFailed(error: string): CheckOutcome {
  return { status: "unavailable", summary: "Betterleaks could not scan the change", details: error.split("\n").slice(-20) };
}
