import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeProcessRunner } from "../../src/adapters/platform/process/node-process-runner.js";
import { GoCheckProvider } from "../../src/adapters/stack/go/go-check-provider.js";
import type { ChangeSet } from "../../src/domain/verification/checks.js";
import { runFullCheck } from "../helpers/full-check.js";

const cleanups: (() => Promise<void>)[] = [];

/** Railguard's cache root for the test: the mutation cache lives there, never in the user's. */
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
 * one package, and gremlins exits with GREMLINS_EXIT without writing a report, as it does for a
 * package that only declares types.
 */
async function module(gremlinsExit: number) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "railguard-mutation-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, ".bin");
  await mkdir(join(root, "internal/port"), { recursive: true });
  await mkdir(bin);
  await writeFile(join(root, "go.mod"), "module example.com/svc\n\ngo 1.26\n");
  await writeFile(join(root, "internal/port/port.go"), "package port\n\n// Reader reads.\ntype Reader interface{ Read() }\n");
  await writeFile(join(bin, "go"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "list -e -f {{.Dir}} "*) echo "$PWD/internal/port" ;;',
    `  *" unleash "*) echo "No results to report."; exit ${gremlinsExit} ;;`,
    "esac",
    "exit 0",
    "",
  ].join("\n"));
  await chmod(join(bin, "go"), 0o755);
  const changes: ChangeSet = { base: null, baseRef: null, files: new Map([["internal/port/port.go", "all"]]), deleted: [], staged: false };
  return { root, environment: { PATH: `${bin}:${process.env.PATH ?? ""}` }, changes };
}

describe("go-mutation on a package without statements", () => {
  it("passes in the verify script and on a change when gremlins succeeds without a report", async () => {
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

/** A report Gremlins v0.6.0 wrote for `calc/calc.go` below with `--test-cpu=0`. */
const gremlinsReport = resolve(import.meta.dirname, "../fixtures/gremlins/unleash-v0.6.0.json");

/**
 * A module whose `go` stands in for the toolchain: `go list` finds `calc`, and gremlins records
 * its arguments and writes the real v0.6.0 report wherever `-o` points.
 */
async function reportingModule(gremlins = "", report = gremlinsReport) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "railguard-mutation-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, ".bin");
  await mkdir(join(root, "calc"), { recursive: true });
  await mkdir(bin);
  await writeFile(join(root, "go.mod"), `module example.com/svc\n\ngo 1.26\n${gremlins}`);
  await writeFile(join(root, "calc/calc.go"), [
    "package calc", "", "// Max returns the larger value.", "func Max(a, b int) int {", "\tif a > b {", "\t\treturn a",
    "\t}", "\treturn b", "}", "", "// Neg negates a value.", "func Neg(a int) int {", "\treturn -a", "}", "",
  ].join("\n"));
  await writeFile(join(bin, "go"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "list -e -f {{.Dir}} "*) echo "$PWD/calc"; exit 0 ;;',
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
  it("fails on lived and not covered mutants and runs every test with the default CPU count", async () => {
    const { root, environment, changes, args } = await reportingModule();
    const provider = new GoCheckProvider(new NodeProcessRunner());

    expect(await runFullCheck(root, provider, "go-mutation", {}, environment))
      .toMatchObject({ code: 1, output: expect.stringContaining("3 mutant(s) survived or were not covered") });
    const previous = process.env.PATH;
    process.env.PATH = environment.PATH;
    try {
      const outcome = await provider.run("go-mutation", { repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, changes });
      expect(outcome).toMatchObject({
        status: "failed",
        summary: "3 mutant(s) survived on changed lines",
        details: [
          "calc/calc.go:5:7 CONDITIONALS_BOUNDARY LIVED",
          "calc/calc.go:13:9 INVERT_NEGATIVES NOT COVERED",
          "calc/calc.go:13:9 ARITHMETIC_BASE NOT COVERED",
        ],
      });
    } finally {
      process.env.PATH = previous;
    }
    const runs = await args();
    expect(runs).toHaveLength(2);
    for (const run of runs) expect(run).toMatch(/ unleash --test-cpu=0 /u);
  });
});

describe("go-mutation build cache", () => {
  it("builds mutants in a cache of their own and removes it, in the verify script and on a change", async () => {
    const { root, environment, changes, caches } = await reportingModule();
    const shared = join(root, ".shared-go-build");
    const provider = new GoCheckProvider(new NodeProcessRunner());

    await runFullCheck(root, provider, "go-mutation", {}, { ...environment, GOCACHE: shared });
    const previous = { PATH: process.env.PATH, GOCACHE: process.env.GOCACHE };
    process.env.PATH = environment.PATH;
    process.env.GOCACHE = shared;
    try {
      await provider.run("go-mutation", { repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, changes });
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    const [script, change] = await caches();
    expect(script).not.toBe("");
    expect(script).not.toBe(shared);
    expect(existsSync(script!)).toBe(false);
    // A change judges its mutants in Railguard's own cache, which keeps what the tests built.
    const kept = join(cacheHome, "railguard", "go-mutation");
    expect(change).toBe(kept);
    expect(existsSync(kept)).toBe(true);
    expect(existsSync(join(kept, "mutant"))).toBe(false);
    expect(existsSync(`${kept}.lock`)).toBe(false);
    expect(existsSync(join(shared, "mutant"))).toBe(false);
  });

  it("builds in a cache of its own while another live run holds Railguard's", async () => {
    const { root, environment, changes, caches } = await reportingModule();
    const lock = join(cacheHome, "railguard", "go-mutation.lock");
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, "owner"), `${process.pid} another-run`);
    const previous = process.env.PATH;
    process.env.PATH = environment.PATH;
    try {
      await new GoCheckProvider(new NodeProcessRunner()).run("go-mutation", { repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, changes });
    } finally {
      process.env.PATH = previous;
    }
    const [used] = await caches();
    expect(used).not.toBe(join(cacheHome, "railguard", "go-mutation"));
    expect(existsSync(used!)).toBe(false);
    expect(existsSync(lock)).toBe(true);
  });

  it("leaves the cache alone once another run has taken its lock", async () => {
    const { root, environment, changes } = await reportingModule();
    // While gremlins runs, another run takes the lock over.
    const go = join(root, ".bin", "go");
    await writeFile(go, (await readFile(go, "utf8")).replace(
      ': > "$GOCACHE/mutant"',
      ': > "$GOCACHE/mutant" && printf "%s" "4242 another-run" > "$GOCACHE.lock/owner"',
    ));
    const previous = process.env.PATH;
    process.env.PATH = environment.PATH;
    try {
      await new GoCheckProvider(new NodeProcessRunner()).run("go-mutation", { repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, changes });
    } finally {
      process.env.PATH = previous;
    }
    const kept = join(cacheHome, "railguard", "go-mutation");
    expect(existsSync(join(kept, "mutant"))).toBe(true);
    expect(await readFile(join(`${kept}.lock`, "owner"), "utf8")).toBe("4242 another-run");
  });

  it("takes over a lock whose run is gone", async () => {
    const { root, environment, changes, caches } = await reportingModule();
    const lock = join(cacheHome, "railguard", "go-mutation.lock");
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, "owner"), "2147483646 a-run-that-is-gone");
    const previous = process.env.PATH;
    process.env.PATH = environment.PATH;
    try {
      await new GoCheckProvider(new NodeProcessRunner()).run("go-mutation", { repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, changes });
    } finally {
      process.env.PATH = previous;
    }
    expect(await caches()).toEqual([join(cacheHome, "railguard", "go-mutation")]);
    expect(existsSync(lock)).toBe(false);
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
    await writeFile(join(root, "go.mod"), "module example.com/svc\n\ngo 1.26\n");
    await writeFile(join(bin, "go"), [
      "#!/bin/sh",
      'case "$*" in',
      '  "list -e -f {{.Dir}} "*) echo "$PWD/internal/port" ;;',
      `  *" unleash "*) for last; do :; done; echo "$last" >> ${JSON.stringify(unleashed)} ;;`,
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

/**
 * Two packages whose `go` stands in for the toolchain: `go test -c` leaves a dependency build in
 * GOCACHE, and gremlins records what it finds there before it leaves a mutant build of its own.
 */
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
  await writeFile(join(root, "go.mod"), "module example.com/svc\n\ngo 1.26\n");
  await writeFile(join(bin, "go"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "list -e -f {{.Dir}} "*) printf \'%s\\n\' "$PWD/one" "$PWD/two"; exit 0 ;;',
    '  "test -c "*) mkdir -p "$GOCACHE" && : > "$GOCACHE/dependency"; exit 0 ;;',
    "  *\" unleash \"*)",
    `    { [ -e "$GOCACHE/dependency" ] && echo dependency; [ -e "$GOCACHE/mutant" ] && echo mutant; echo end; } >> ${JSON.stringify(seen)}`,
    '    sleep 1; : > "$GOCACHE/mutant"; exit 0 ;;',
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
  it("keeps what the tests build and removes each package's mutant builds before the next", async () => {
    const expected = ["dependency", "end", "dependency", "end"];
    const verify = await twoPackageModule();
    await runFullCheck(verify.root, new GoCheckProvider(new NodeProcessRunner()), "go-mutation", {}, verify.environment);
    expect(await verify.seen()).toEqual(expected);

    const change = await twoPackageModule();
    const previous = process.env.PATH;
    process.env.PATH = change.environment.PATH;
    try {
      await new GoCheckProvider(new NodeProcessRunner()).run("go-mutation", {
        repositoryRoot: change.root, unitRoot: ".", params: {}, inputs: {}, changes: change.changes,
      });
    } finally {
      process.env.PATH = previous;
    }
    expect(await change.seen()).toEqual(expected);
  });
});

const gremlins091 = "\ntool github.com/go-gremlins/gremlins/cmd/gremlins\n\nrequire github.com/go-gremlins/gremlins v0.9.1 // indirect\n";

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

  it("mutates only the changed lines with Gremlins v0.9.1, without the project's whole-package thresholds", async () => {
    const { outcome, runs } = await judge(gremlins091);

    expect(outcome).toMatchObject({ status: "failed", summary: "3 mutant(s) survived on changed lines" });
    expect(runs).toEqual([expect.stringMatching(/ unleash --test-cpu=0 --diff 0123abc --threshold-efficacy 0 --threshold-mcover 0 --silent /u)]);
  });

  it("keeps the whole-package run with an older Gremlins, whose --diff matches no file below the root", async () => {
    const { runs } = await judge(gremlins091.replace("v0.9.1", "v0.6.0"));

    expect(runs).toEqual([expect.not.stringContaining("--diff")]);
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

/** A report Gremlins v0.6.0 wrote for `conflict/conflict.go` below with `--test-cpu=0`. */
const switchReport = resolve(import.meta.dirname, "../fixtures/gremlins/switch-v0.6.0.json");

/**
 * The profile Go 1.27.0's `go test -covermode=set` wrote for the same module. From Go 1.27 a
 * clause's block starts at its first statement (`12.3`, `14.3`, `15.17`); up to Go 1.26 it starts
 * right after the header's colon (`11.18`, `13.23`, `15.16`).
 */
const go127Profile = resolve(import.meta.dirname, "../fixtures/go/switch-cover-go1.27.0.out");

/**
 * A real module with a switch: its test runs the second clause, whose body sits on the line after
 * the header as gofmt lays it out, and the third, whose body shares the header's line; the first
 * never runs. Gremlins stands in for the pinned tool and writes its real v0.6.0 report. Every other
 * `go` command is the real one, the build of the case-header helper included; the coverage run is
 * the local Go's, or, with `profile`, writes that recorded profile instead.
 */
async function switchModule(profile?: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "railguard-mutation-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, ".bin");
  await mkdir(join(root, "conflict"), { recursive: true });
  await mkdir(bin);
  await writeFile(join(root, "go.mod"), "module example.com/svc\n\ngo 1.26\n");
  await writeFile(join(root, "conflict/conflict.go"), [
    "package conflict", "", 'import "errors"', "", "// ErrConflict reports a version that changed since it was read.",
    'var ErrConflict = errors.New("conflict")', "", "// Check returns the version when it is still the one seen.",
    "func Check(err error, seen, version int) (int, error) {", "\tswitch {", "\tcase err != nil:", "\t\treturn 0, err",
    "\tcase seen != version:", "\t\treturn 0, ErrConflict", "\tcase seen < 0: return 0, ErrConflict", "\t}",
    "\treturn version, nil", "}", "",
  ].join("\n"));
  await writeFile(join(root, "conflict/conflict_test.go"), [
    "package conflict", "", "import (", '\t"errors"', '\t"testing"', ")", "",
    "func TestCheckRefusesAChangedVersion(t *testing.T) {", "\tif _, err := Check(nil, 1, 2); !errors.Is(err, ErrConflict) {",
    '\t\tt.Fatalf("got %v, want ErrConflict", err)', "\t}", "\tif _, err := Check(nil, -1, -1); !errors.Is(err, ErrConflict) {",
    '\t\tt.Fatalf("got %v, want ErrConflict", err)', "\t}", "}", "",
  ].join("\n"));
  const realGo = (await new NodeProcessRunner().run("sh", ["-c", "command -v go"], { cwd: root })).stdout.trim();
  await writeFile(join(bin, "go"), [
    "#!/bin/sh",
    'case "$*" in',
    '  "tool -modfile=go.mod -n gremlins") exit 0 ;;',
    "  *\" unleash \"*)",
    '    while [ "$#" -gt 0 ]; do [ "$1" = "-o" ] && report=$2; shift; done',
    `    cp ${JSON.stringify(switchReport)} "$report"; exit 0 ;;`,
    ...(profile === undefined ? [] : [
      '  "test "*"-coverprofile="*)',
      '    for arg in "$@"; do case "$arg" in -coverprofile=*) out=${arg#-coverprofile=} ;; esac; done',
      `    cp ${JSON.stringify(profile)} "$out"; exit 0 ;;`,
    ]),
    "esac",
    `exec ${JSON.stringify(realGo)} "$@"`,
    "",
  ].join("\n"));
  await chmod(join(bin, "go"), 0o755);
  const judge = async (changedLines: readonly number[]) => {
    const changes: ChangeSet = {
      base: null, baseRef: null, files: new Map([["conflict/conflict.go", new Set(changedLines)]]), deleted: [], staged: false,
    };
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous ?? ""}`;
    try {
      return await new GoCheckProvider(new NodeProcessRunner()).run("go-mutation", {
        repositoryRoot: root, unitRoot: ".", params: {}, inputs: {}, changes,
      });
    } finally {
      process.env.PATH = previous;
    }
  };
  return { judge };
}

// Each test builds the module, its coverage helper and Gremlins' mutants with a cold cache; with
// the suite's files running in parallel on a CI runner this takes longer than the default limit.
const slowGoTest = 120_000;

const limitation = (position: string, type: string) =>
  `conflict/conflict.go:${position} ${type} NOT COVERED: engine limitation, a case header has no coverage block; its clause ran`;

describe.each([
  ["the local Go's profile", undefined],
  ["a recorded Go 1.27 profile", go127Profile],
])("go-mutation on a NOT COVERED case header, with %s", (_name, profile) => {
  it("reports it as an engine limitation when its clause's body ran, on the next line or the header's", async () => {
    const { judge } = await switchModule(profile);

    expect(await judge([13, 14, 15])).toEqual({
      status: "passed",
      summary: "0 mutant(s) killed on changed lines; 3 on case headers left to the engine's limitation",
      details: [
        limitation("13:12", "CONDITIONALS_NEGATION"),
        limitation("15:12", "CONDITIONALS_NEGATION"),
        limitation("15:12", "CONDITIONALS_BOUNDARY"),
      ],
    });
  }, slowGoTest);

  it("still fails when its clause's body never ran", async () => {
    const { judge } = await switchModule(profile);

    expect(await judge([11, 12, 13])).toEqual({
      status: "failed",
      summary: "1 mutant(s) survived on changed lines; 1 on case headers left to the engine's limitation",
      details: ["conflict/conflict.go:11:11 CONDITIONALS_NEGATION NOT COVERED", limitation("13:12", "CONDITIONALS_NEGATION")],
    });
  }, slowGoTest);
});
