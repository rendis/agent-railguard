import { execFileSync } from "node:child_process";
import { chmod, readFile, realpath } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { NodeProcessRunner } from "../../src/adapters/platform/process/node-process-runner.js";
import { CommandCheckProvider } from "../../src/adapters/verification/command-check-provider.js";
import type { CheckRequest } from "../../src/domain/verification/checks.js";
import { runFullCheck } from "../helpers/full-check.js";
import { createTempRepository } from "../helpers/temp-repository.js";

// The catalog's default commands ask a build tool where a unit sits in its build and pick the
// modules it runs. Stand-ins for mvn, gradle and cargo answer as the tools do and record how each
// was called, so the choice is tested without the tools themselves.
const record = '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$RAILGUARD_TEST_LOG"\n';
const tools = {
  // `validate` is how a command asks Maven whether a module sits in a reactor.
  "bin/mvn": `${record}case "$*" in *validate*) [ -z "$RAILGUARD_TEST_NO_REACTOR" ];; esac\n`,
  "bin/gradle": `#!/bin/sh\ncase "$*" in *--dry-run*) printf ':app:buildDependents SKIPPED\\r\\n:lib:buildDependents SKIPPED\\r\\n';; *) ${record.split("\n")[1]};; esac\n`,
  "bin/cargo": [
    "#!/bin/sh",
    'ws=$RAILGUARD_TEST_WORKSPACE',
    'case "$1 $*" in',
    '  "locate-project "*--workspace*) echo "$ws/Cargo.toml";;',
    '  locate-project*) echo "$PWD/Cargo.toml";;',
    '  metadata*) printf \'{"packages":[{"name":"foo","manifest_path":"%s/crates/foo/Cargo.toml"}%s],"workspace_root":"%s"}\\n\' "$ws" "${RAILGUARD_TEST_ROOT_PACKAGE:+,{\\"name\\":\\"app\\",\\"manifest_path\\":\\"$ws/Cargo.toml\\"\\}}" "$ws";;',
    '  tree*) case "$*" in *"--depth 0"*) printf \'foo v0.1.0 (%s)\\n\' "$PWD";; *) printf \'foo v0.1.0 (/w/crates/foo)\\nbar v0.1.0 (/w/crates/bar) (*)\\n\';; esac;;',
    `  *) ${record.split("\n")[1]};;`,
    "esac",
    "",
  ].join("\n"),
};

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

interface CatalogProfile {
  readonly inputs: Record<string, { default: string[] }>;
  readonly checks: { params: Record<string, string> }[];
}

async function catalogProfile(profile: string): Promise<CatalogProfile> {
  const catalog = parse(await readFile(join(import.meta.dirname, "../../railguard.yaml"), "utf8")) as Record<string, unknown>;
  const find = (node: unknown): Record<string, CatalogProfile> | undefined => {
    if (node === null || typeof node !== "object") return undefined;
    const entries = node as Record<string, unknown>;
    if ("verification-profiles" in entries) return entries["verification-profiles"] as never;
    for (const value of Object.values(entries)) {
      const found = find(value);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return find(catalog)![profile]!;
}

type Mode = "changed" | "inherited" | "script";

/**
 * Runs a profile's default test command in `unit` and returns how the stand-in tools were called:
 * for a change to the unit's own files, for one it only inherits, or in the verify script.
 */
async function calls(
  files: Readonly<Record<string, string>>,
  unit: string,
  profile: string,
  mode: Mode = "changed",
  answers: Readonly<Record<string, string>> = {},
): Promise<string[]> {
  const repository = await createTempRepository({ ...tools, ...files });
  cleanup = repository.cleanup;
  const root = await realpath(repository.root);
  for (const tool of Object.keys(tools)) await chmod(join(root, tool), 0o755);
  execFileSync("git", ["init", "-q"], { cwd: root });
  const log = join(root, "calls.log");
  const environment = {
    PATH: `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`, RAILGUARD_TEST_LOG: log, RAILGUARD_TEST_WORKSPACE: root, ...answers,
  };
  const { inputs: declared, checks } = await catalogProfile(profile);
  const inputs = { test_command: [declared.test_command!.default[0]!] };
  const params = checks.find((check) => check.params.input === "test_command")!.params;
  if (mode === "script") {
    await runFullCheck(join(root, unit), new CommandCheckProvider(new NodeProcessRunner()), "command", { params, inputs }, environment);
  } else {
    const request: CheckRequest = {
      repositoryRoot: root, unitRoot: unit, params, inputs,
      changes: { base: null, baseRef: null, files: new Map([[`${unit}/pom.xml`, "all" as const]]), deleted: [], staged: false },
      ...(mode === "inherited" ? { inheritedChange: true } : {}),
    };
    await new CommandCheckProvider(new NodeProcessRunner(() => ({ ...process.env, ...environment }))).run("command", request);
  }
  return (await readFile(log, "utf8").catch(() => "")).trim().split("\n");
}

const pom = (...modules: string[]) => `<project><modules>${modules.map((module) => `\n  <module>${module}</module>`).join("")}\n</modules></project>\n`;

const child = (parent: string) => `<project>\n  <parent>\n    <relativePath>${parent}</relativePath>\n  </parent>\n</project>\n`;

describe.skipIf(process.platform === "win32")("default commands of the Java and Rust profiles", () => {
  it("runs a Maven module from the reactor that lists it, with its dependents when its own files changed", async () => {
    const reactor = { "pom.xml": pom("a", "b"), "a/pom.xml": pom(), "b/pom.xml": pom() };

    expect(await calls(reactor, "b", "java-quality")).toEqual(["-q -f ../pom.xml -pl b -am -amd test"]);
    // Every module that shares an inherited file runs, so none takes in its dependents.
    expect(await calls(reactor, "b", "java-quality", "inherited")).toEqual(["-q -f ../pom.xml -pl b -am test"]);
  });

  it("leaves a module to its reactor in the verify script only once Maven confirms it sits there", async () => {
    const reactor = { "pom.xml": pom("a", "b"), "a/pom.xml": pom(), "b/pom.xml": pom() };

    expect(await calls(reactor, "b", "java-quality", "script")).toEqual(["-q -f ../pom.xml -pl b validate"]);
    expect(await calls(reactor, "b", "java-quality", "script", { RAILGUARD_TEST_NO_REACTOR: "1" }))
      .toEqual(["-q -f ../pom.xml -pl b validate", "-q -f ../pom.xml -pl b -am test"]);
  });

  it("finds the reactor through a directory without a pom, through nested aggregators and beside the module", async () => {
    expect(await calls({ "pom.xml": pom("libs/core"), "libs/core/pom.xml": pom() }, "libs/core", "java-quality"))
      .toEqual(["-q -f ../../pom.xml -pl libs/core -am -amd test"]);
    expect(await calls({ "pom.xml": pom("mid"), "mid/pom.xml": pom("x"), "mid/x/pom.xml": pom() }, "mid/x", "java-quality"))
      .toEqual(["-q -f ../../pom.xml -pl mid/x -am -amd test"]);
    expect(await calls({ "parent/pom.xml": pom("../a", "../b"), "a/pom.xml": child("../parent/pom.xml"), "b/pom.xml": child("../parent") }, "a", "java-quality"))
      .toEqual(["-q -f ../parent/pom.xml -pl ../a -am -amd test"]);
    expect(await calls({ "parent/pom.xml": pom("../a"), "a/pom.xml": child("../parent"), "b/pom.xml": child("../parent") }, "b", "java-quality"))
      .toEqual(["-q -f ./pom.xml -N test"]);
  });

  it("runs a reactor's root alone for a change, where its modules run themselves, and whole in the verify script", async () => {
    const reactor = { "pom.xml": pom("a"), "a/pom.xml": pom(), "tools/pom.xml": pom() };

    expect(await calls(reactor, ".", "java-quality")).toEqual(["-q -f ./pom.xml -N test"]);
    expect(await calls(reactor, ".", "java-quality", "script")).toEqual(["-q -f ./pom.xml test"]);
    // A project that no pom lists is the root of its own build.
    expect(await calls(reactor, "tools", "java-quality")).toEqual(["-q -f ./pom.xml -N test"]);
    expect(await calls(reactor, "tools", "java-quality", "script")).toEqual(["-q -f ./pom.xml test"]);
  });

  it("runs the tests of the Gradle projects that the build's own plan names as dependents", async () => {
    const build = { "settings.gradle": "", "lib/build.gradle": "" };

    expect(await calls(build, "lib", "java-quality")).toEqual(["-q :app:test :lib:test"]);
    expect(await calls(build, "lib", "java-quality", "inherited")).toEqual(["-q test"]);
    expect(await calls(build, "lib", "java-quality", "script")).toEqual(["-q test"]);
  });

  it("tests a crate alone, and with the workspace crates that Cargo lists as depending on it when its own files changed", async () => {
    const workspace = { "Cargo.toml": "", "crates/foo/Cargo.toml": "" };

    expect(await calls(workspace, "crates/foo", "rust-quality")).toEqual(["test -p bar@0.1.0 -p foo@0.1.0"]);
    expect(await calls(workspace, "crates/foo", "rust-quality", "inherited")).toEqual(["test -p foo@0.1.0"]);
    expect(await calls(workspace, "crates/foo", "rust-quality", "script")).toEqual(["test -p foo@0.1.0"]);
  });

  it("runs nothing at a Cargo workspace root that holds no crate, and the root's own crate where it holds one", async () => {
    const workspace = { "Cargo.toml": "", "crates/foo/Cargo.toml": "" };
    const rootPackage = { RAILGUARD_TEST_ROOT_PACKAGE: "1" };

    expect(await calls(workspace, ".", "rust-quality")).toEqual([""]);
    expect(await calls(workspace, ".", "rust-quality", "script")).toEqual([""]);
    expect(await calls(workspace, ".", "rust-quality", "script", rootPackage)).toEqual(["test -p foo@0.1.0"]);
  });
});
