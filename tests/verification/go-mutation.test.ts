import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeProcessRunner } from "../../src/adapters/platform/process/node-process-runner.js";
import { GoCheckProvider } from "../../src/adapters/stack/go/go-check-provider.js";
import type { ChangeSet } from "../../src/domain/verification/checks.js";
import { runFullCheck } from "../helpers/full-check.js";

const go = execFileSync("sh", ["-c", "command -v go"], { encoding: "utf8" }).trim();
const listPackages = `  "list "*) exec ${JSON.stringify(go)} "$@" ;;`;

const gremlins091 = "\ntool github.com/go-gremlins/gremlins/cmd/gremlins\n\nrequire github.com/go-gremlins/gremlins v0.9.1 // indirect\n";
const goMod = "module example.com/svc\n\ngo 1.26\n" + gremlins091;
/** Shell that writes a report without mutants wherever `-o` points. */
const emptyReport = `while [ "$#" -gt 0 ]; do [ "$1" = "-o" ] && printf '{"files":[]}' > "$2"; shift; done`;

const cleanups: (() => Promise<void>)[] = [];

/** Isolate any accidental writes to the user's cache. */
let cacheHome = "";

beforeEach(async () => {
  cacheHome = await realpath(await mkdtemp(join(tmpdir(), "railguard-cache-")));
  cleanups.push(() => rm(cacheHome, { recursive: true, force: true }));
  vi.stubEnv("XDG_CACHE_HOME", cacheHome);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/**
 * A module whose `go` stands in for the toolchain: the gremlins tool is pinned, `go list` finds
 * one package, and gremlins exits with GREMLINS_EXIT. By default it writes the empty report of a
 * package that only declares types.
 */
async function module(gremlinsExit: number, writeReport = emptyReport) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "railguard-mutation-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, ".bin");
  await mkdir(join(root, "internal/port"), { recursive: true });
  await mkdir(bin);
  await writeFile(join(root, "go.mod"), goMod);
  await writeFile(join(root, "internal/port/port.go"), "package port\n\n// Reader reads.\ntype Reader interface{ Read() }\n");
  await writeFile(join(bin, "go"), [
    "#!/bin/sh",
    'case "$*" in',
    listPackages,
    `  *" unleash "*) echo "No results to report."; ${writeReport}; exit ${gremlinsExit} ;;`,
    "esac",
    "exit 0",
    "",
  ].join("\n"));
  await chmod(join(bin, "go"), 0o755);
  const changes: ChangeSet = { base: null, baseRef: null, files: new Map([["internal/port/port.go", "all"]]), deleted: [], staged: false };
  return { root, environment: { PATH: `${bin}:${process.env.PATH ?? ""}` }, changes };
}

describe("go-mutation on a package without statements", () => {
  it("gives gremlins a comparison Git accepts when the change has several merge bases", async () => {
    const { root, environment, changes } = await module(0, `git diff --quiet --merge-base "$(printf '%s' "$*" | sed 's/.*--diff \\([^ ]*\\).*/\\1/')" || [ "$?" -eq 1 ] || exit 9; ${emptyReport}`);
    const git = (...args: string[]) => execFileSync("git", [
      "-C", root, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args,
    ], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-qm", "init");
    git("checkout", "-qb", "feature");
    git("commit", "-qm", "mine", "--allow-empty");
    git("checkout", "-q", "main");
    git("commit", "-qm", "theirs", "--allow-empty");
    git("checkout", "-q", "feature");
    git("merge", "-q", "--no-edit", "main");
    const base = git("commit-tree", "HEAD^{tree}", "-p", "HEAD^1", "-p", "HEAD^2", "-m", "both");
    expect(git("merge-base", "--all", "HEAD", base).split("\n")).toHaveLength(2);
    vi.stubEnv("PATH", environment.PATH);

    expect(await new GoCheckProvider(new NodeProcessRunner()).run("go-mutation", {
      repositoryRoot: root, unitRoot: ".", params: {}, inputs: { packages: ["./internal/..."] },
      changes: { ...changes, base, baseRef: base },
    })).toMatchObject({ status: "passed" });
  });

  it("passes in the verify script and on a change when gremlins finds no mutant", async () => {
    const { root, environment, changes } = await module(0);
    const provider = new GoCheckProvider(new NodeProcessRunner());

    expect(await runFullCheck(root, provider, "go-mutation", { inputs: { packages: ["./internal/..."] } }, environment))
      .toMatchObject({ code: 0 });
    const previous = process.env.PATH;
    process.env.PATH = environment.PATH;
    try {
      const outcome = await provider.run("go-mutation", {
        repositoryRoot: root, unitRoot: ".", params: {}, inputs: { packages: ["./internal/..."] }, changes,
      });
      expect(outcome).toMatchObject({ status: "passed", summary: "0 mutant(s) killed on changed lines" });
    } finally {
      process.env.PATH = previous;
    }
  });

  it("fails when gremlins itself fails", async () => {
    const { root, environment } = await module(3);

    expect(await runFullCheck(root, new GoCheckProvider(new NodeProcessRunner()), "go-mutation", { inputs: { packages: ["./internal/..."] } }, environment))
      .toMatchObject({ code: 1, output: expect.stringContaining("Gremlins failed for ./internal/port") });
  });
});

/** What Gremlins v0.9.1 reported for `calc/calc.go` below. */
const gremlinsReport = resolve(import.meta.dirname, "../fixtures/gremlins/unleash-v0.9.1.json");

/**
 * A module whose `go` stands in for the toolchain: `go list` finds `calc`, and gremlins records
 * its arguments and writes the real report wherever `-o` points.
 */
async function reportingModule(gremlins = "", report = gremlinsReport) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "railguard-mutation-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, ".bin");
  await mkdir(join(root, "calc"), { recursive: true });
  await mkdir(bin);
  await writeFile(join(root, "go.mod"), `module example.com/svc\n\ngo 1.26\n${gremlins || gremlins091}`);
  await writeFile(join(root, "calc/calc.go"), [
    "package calc", "", "// Max returns the larger value.", "func Max(a, b int) int {", "\tif a > b {", "\t\treturn a",
    "\t}", "\treturn b", "}", "", "// Neg negates a value.", "func Neg(a int) int {", "\treturn -a", "}", "",
  ].join("\n"));
  await writeFile(join(bin, "go"), [
    "#!/bin/sh",
    'case "$*" in',
    `  "run "*) exec ${JSON.stringify(go)} "$@" ;;`,
    listPackages,
    "  *\" unleash \"*)",
    `    printf '%s\\n' "$*" >> ${JSON.stringify(join(root, ".gremlins-args"))}`,
    `    printf '%s\\n' "$GOCACHE" >> ${JSON.stringify(join(root, ".gremlins-cache"))}`,
    '    mkdir -p "$GOCACHE" && : > "$GOCACHE/mutant"',
    '    while [ "$#" -gt 0 ]; do [ "$1" = "-o" ] && report=$2; shift; done',
    `    cp ${JSON.stringify(report)} "$report"; exit 0 ;;`,
    "esac",
    "exit 0",
    "",
  ].join("\n"));
  await chmod(join(bin, "go"), 0o755);
  const changes: ChangeSet = { base: null, baseRef: null, files: new Map([["calc/calc.go", "all"]]), deleted: [], staged: false };
  const args = async () => (await readFile(join(root, ".gremlins-args"), "utf8")).trim().split("\n");
  const caches = async () => (await readFile(join(root, ".gremlins-cache"), "utf8")).trim().split("\n");
  return { root, environment: { PATH: `${bin}:${process.env.PATH ?? ""}` }, changes, args, caches };
}

describe("go-mutation on a real Gremlins report", () => {
  it.each([
    ["empty file", "", "failed", 1],
    ["truncated report", '{"go_module":"example.com/svc","files":[', "failed", 1],
    ["missing file list", "{}", "failed", 1],
    ["missing mutations", '{"files":[{"file_name":"calc/calc.go"}]}', "failed", 1],
    ["unknown status", '{"files":[{"file_name":"calc.go","mutations":[{"status":"UNKNOWN","type":"A","line":1,"column":1}]}]}', "failed", 1],
    ["dry run", '{"files":[{"file_name":"calc.go","mutations":[{"status":"RUNNABLE","type":"A","line":1,"column":1}]}]}', "failed", 1],
    ["no mutants", '{"go_module":"example.com/svc","files":[]}', "passed", 0],
  ] as const)("distinguishes absent evidence from zero mutations in both modes: %s", async (_, contents, status, code) => {
    const report = join(cacheHome, "report.json");
    await writeFile(report, contents);
    const { root, environment, changes } = await reportingModule("", report);
    const provider = new GoCheckProvider(new NodeProcessRunner());
    const full = await runFullCheck(root, provider, "go-mutation", {}, environment);
    vi.stubEnv("PATH", environment.PATH);
    const changed = await provider.run("go-mutation", { repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, changes });

    expect({ full, changed }).toMatchObject({ full: { code }, changed: { status } });
  });

  it("fails on lived and not covered mutants", async () => {
    const { root, environment, changes } = await reportingModule();
    const provider = new GoCheckProvider(new NodeProcessRunner());

    expect(await runFullCheck(root, provider, "go-mutation", {}, environment))
      .toMatchObject({ code: 1, output: expect.stringContaining("2 mutant(s) survived or were not covered") });
    const previous = process.env.PATH;
    process.env.PATH = environment.PATH;
    try {
      const outcome = await provider.run("go-mutation", { repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, changes });
      expect(outcome).toMatchObject({
        status: "failed",
        summary: "2 mutant(s) survived on changed lines",
        details: [
          "calc/calc.go:5:7 CONDITIONALS_BOUNDARY LIVED",
          "calc/calc.go:13:9 INVERT_NEGATIVES NOT COVERED",
        ],
      });
    } finally {
      process.env.PATH = previous;
    }
  });
});

describe("go-mutation build cache", () => {
  it("isolates overlapping runs, cleans up after survivors and leaves the caller's cache alone", async () => {
    const { root, environment, changes, caches } = await reportingModule();
    const shared = join(root, ".shared-go-build");
    await mkdir(shared);
    await writeFile(join(shared, "unrelated"), "keep");
    vi.stubEnv("PATH", environment.PATH);
    vi.stubEnv("GOCACHE", shared);
    const provider = new GoCheckProvider(new NodeProcessRunner());
    const run = () => provider.run("go-mutation", { repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, changes });
    const [full, first, second] = await Promise.all([runFullCheck(root, provider, "go-mutation"), run(), run()]);
    expect(full).toMatchObject({ code: 1, output: expect.stringContaining("2 mutant(s) survived") });
    expect(first.status).toBe("failed");
    expect(second.status).toBe("failed");
    const used = await caches();
    expect(new Set(used).size).toBe(3);
    for (const cache of used) {
      expect(cache).not.toBe(shared);
      expect(existsSync(cache)).toBe(false);
    }
    expect(await readFile(join(shared, "unrelated"), "utf8")).toBe("keep");
    expect(existsSync(join(shared, "mutant"))).toBe(false);
    expect(existsSync(join(cacheHome, "railguard", "go-mutation"))).toBe(false);
  });
});

describe("go-mutation in a repository whose path holds a space", () => {
  it("mutates each package by its whole directory in the verify script", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "railguard mutation-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const bin = join(root, ".bin");
    const unleashed = join(root, ".unleashed");
    await mkdir(join(root, "internal/port"), { recursive: true });
    await mkdir(bin);
    await writeFile(join(root, "go.mod"), goMod);
    await writeFile(join(root, "internal/port/types.go"), "package port\ntype User int\n");
    await writeFile(join(bin, "go"), [
      "#!/bin/sh",
      'case "$*" in',
      listPackages,
      `  *" unleash "*) for last; do :; done; echo "$last" >> ${JSON.stringify(unleashed)}; ${emptyReport} ;;`,
      "esac",
      "exit 0",
      "",
    ].join("\n"));
    await chmod(join(bin, "go"), 0o755);

    const result = await runFullCheck(root, new GoCheckProvider(new NodeProcessRunner()), "go-mutation", {}, {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    });

    expect(result).toMatchObject({ code: 0 });
    expect((await readFile(unleashed, "utf8")).trim().split("\n")).toEqual(["./internal/port"]);
  });
});

describe("go-mutation with one scope for several modules", () => {
  const scoped = async (packages: string[], options: { unitRoot?: string; roots?: string[]; sharedConfiguration?: string } = {}) => {
    const { root, environment } = await module(0);
    await mkdir(join(root, "acceptance/system"), { recursive: true });
    await writeFile(join(root, "acceptance/go.mod"), "module example.com/svc/acceptance\n\ngo 1.26\n" + gremlins091);
    await writeFile(join(root, "acceptance/system/system.go"), "package system\n\ntype Session int\n");
    const request = { unitRoot: "acceptance", roots: [".", "acceptance"], params: {}, inputs: { packages }, ...options };
    const provider = new GoCheckProvider(new NodeProcessRunner());
    const full = await runFullCheck(join(root, request.unitRoot), provider, "go-mutation", request, environment);
    vi.stubEnv("PATH", environment.PATH);
    const changed = await provider.run("go-mutation", {
      ...request, repositoryRoot: root,
      changes: { base: null, baseRef: null, deleted: [], staged: false,
        files: new Map([["acceptance/system/system.go", "all"], ["internal/port/port.go", "all"]]) },
    });
    return { full, changed };
  };

  it("skips the module that does not have the folder and says so", async () => {
    expect(await scoped(["./internal/..."])).toMatchObject({
      full: { code: 0, output: expect.stringMatching(/This module has none of \.\/internal\/\.\.\.\n-- skipped\n$/) },
      changed: { status: "skipped", summary: "This module has none of ./internal/..." },
    });
  });

  it("judges the folders the module does have", async () => {
    expect(await scoped(["./internal/...", "./system"])).toMatchObject({
      full: { code: 0 }, changed: { status: "passed", summary: "0 mutant(s) killed on changed lines" },
    });
    expect(await scoped(["./internal/...", "./system"], { unitRoot: "." })).toMatchObject({
      full: { code: 0 }, changed: { status: "passed" },
    });
  });

  it("blocks a folder that no module has", async () => {
    for (const packages of [["./internl/..."], ["./system", "./internl/..."]]) {
      expect(await scoped(packages)).toMatchObject({
        full: { code: 4, output: expect.stringContaining("No Go module here has ./internl/...") },
        changed: { status: "unavailable", summary: expect.stringContaining("No Go module here has ./internl/...") },
      });
    }
    expect(await scoped(["./internl/..."], { unitRoot: ".", roots: ["."] })).toMatchObject({
      full: { code: 4 }, changed: { status: "unavailable" },
    });
  });

  it("skips a repository without the folder of a shared policy", async () => {
    expect(await scoped(["./internl/..."], { sharedConfiguration: cacheHome })).toMatchObject({
      full: { code: 0, output: expect.stringContaining("-- skipped") }, changed: { status: "skipped" },
    });
  });

  it("still blocks a package that Go cannot load", async () => {
    const { root, environment } = await module(0);
    await writeFile(join(root, "internal/port/other.go"), "package other\n");
    const request = { unitRoot: ".", roots: ["."], params: {}, inputs: { packages: ["./internal/..."] } };
    const provider = new GoCheckProvider(new NodeProcessRunner());
    expect(await runFullCheck(root, provider, "go-mutation", request, environment)).toMatchObject({ code: 1 });
  });
});

async function twoPackageModule() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "railguard-mutation-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, ".bin");
  const seen = join(root, ".gremlins-seen");
  for (const name of ["one", "two"]) {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, `${name}.go`), `package ${name}\n\n// Neg negates.\nfunc Neg(a int) int { return -a }\n`);
  }
  await mkdir(bin);
  await writeFile(join(root, "go.mod"), goMod);
  await writeFile(join(bin, "go"), [
    "#!/bin/sh",
    'case "$*" in',
    listPackages,
    `  "test -c "*) echo warmup >> ${JSON.stringify(seen)} ;;`,
    `  *" unleash "*) mkdir -p "$GOCACHE"; echo "$GOCACHE" >> ${JSON.stringify(seen)}; ${emptyReport} ;;`,
    "esac",
    "exit 0",
    "",
  ].join("\n"));
  await chmod(join(bin, "go"), 0o755);
  const changes: ChangeSet = {
    base: null, baseRef: null, deleted: [], staged: false,
    files: new Map([["one/one.go", "all"], ["two/two.go", "all"]]),
  };
  return {
    root, changes, environment: { PATH: `${bin}:${process.env.PATH ?? ""}` },
    seen: async () => (await readFile(seen, "utf8")).trim().split("\n"),
  };
}

describe("go-mutation build cache between packages", () => {
  it("reuses a private cache across packages without prebuilding the tests", async () => {
    const provider = new GoCheckProvider(new NodeProcessRunner());
    const verify = await twoPackageModule();
    expect(await runFullCheck(verify.root, provider, "go-mutation", {}, verify.environment)).toMatchObject({ code: 0 });
    const change = await twoPackageModule();
    vi.stubEnv("PATH", change.environment.PATH);
    expect(await provider.run("go-mutation", {
      repositoryRoot: change.root, unitRoot: ".", params: {}, inputs: {}, changes: change.changes,
    })).toMatchObject({ status: "passed" });
    for (const run of [verify, change]) {
      const seen = await run.seen();
      expect(seen).toEqual([expect.any(String), seen[0]]);
      expect(existsSync(seen[0]!)).toBe(false);
    }
  });
});

describe("go-mutation against a base", () => {
  async function judge(gremlins: string, report?: string) {
    const { root, environment, changes, args } = await reportingModule(gremlins, report);
    const previous = process.env.PATH;
    process.env.PATH = environment.PATH;
    try {
      const outcome = await new GoCheckProvider(new NodeProcessRunner()).run("go-mutation", {
        repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, changes: { ...changes, base: "0123abc" },
      });
      return { outcome, runs: await args() };
    } finally {
      process.env.PATH = previous;
    }
  }

  it("requires a report even when Gremlins succeeds", async () => {
    const { root, environment, changes } = await module(0, ":");
    vi.stubEnv("PATH", environment.PATH);
    const provider = new GoCheckProvider(new NodeProcessRunner());
    expect(await runFullCheck(root, provider, "go-mutation")).toMatchObject({ code: 1, output: expect.stringContaining("no report") });
    expect(await provider.run("go-mutation", { repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, changes }))
      .toMatchObject({ status: "failed", summary: expect.stringContaining("Gremlins report") });
  });

  it.each([
    ["v0.6.0", true], ["v0.9.0", true], ["v0.9.1", false], ["v0.9.2", false], ["v0.10.0", false],
  ])("asks to update Gremlins %s: %s", async (version, old) => {
    const { root, environment, changes } = await module(0);
    await writeFile(join(root, "go.mod"), goMod.replace("v0.9.1", version));
    vi.stubEnv("PATH", environment.PATH);
    const provider = new GoCheckProvider(new NodeProcessRunner());
    const full = await runFullCheck(root, provider, "go-mutation");
    const changed = await provider.run("go-mutation", { repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, changes });

    expect({ full, changed }).toMatchObject({ full: { code: old ? 4 : 0 }, changed: { status: old ? "unavailable" : "passed" } });
    if (old && "output" in full) {
      expect(full.output).toContain("Gremlins v0.9.1 or later");
      expect(changed.summary).toContain("Gremlins v0.9.1 or later");
    }
  });

  it("mutates only the changed lines without the project's whole-package thresholds", async () => {
    const { outcome, runs } = await judge(gremlins091);

    expect(outcome).toMatchObject({ status: "failed", summary: "2 mutant(s) survived on changed lines" });
    expect(runs).toEqual([expect.stringMatching(/ unleash --diff 0123abc --threshold-efficacy 0 --threshold-mcover 0 --silent /u)]);
  });

  it("fails when Gremlins skipped a mutant on a changed line", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "railguard-skipped-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const report = join(root, "report.json");
    await writeFile(report, JSON.stringify({
      go_module: "example.com/svc",
      files: [{ file_name: "calc.go", mutations: [
        { type: "CONDITIONALS_NEGATION", status: "KILLED", line: 5, column: 7 },
        { type: "ARITHMETIC_BASE", status: "SKIPPED", line: 13, column: 9 },
      ] }],
    }));

    const { outcome } = await judge(gremlins091, report);

    expect(outcome).toMatchObject({
      status: "failed",
      summary: "Gremlins skipped 1 mutant(s) on changed lines; its --diff missed them",
      details: ["calc/calc.go:13:9 ARITHMETIC_BASE SKIPPED"],
    });
  });
});

it("keeps embedded Go indentation compatible with the generated shell script", () => {
  const check = new GoCheckProvider(new NodeProcessRunner()).full("go-mutation", { params: {}, inputs: { packages: ["./internal/..."] } });
  expect(check.kind).toBe("script");
  if (check.kind === "script") expect(check.body).not.toMatch(/^\t/m);
});
