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

// The catalog's default commands pick the modules a build tool runs. Stand-ins for mvn, gradle and
// cargo record how each was called, so the choice is tested without the tools themselves.
const record = '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$RAILGUARD_TEST_LOG"\n';
const tools = {
  "bin/mvn": record,
  "bin/gradle": `#!/bin/sh\ncase "$*" in *--dry-run*) printf ':app:buildDependents SKIPPED\\r\\n:lib:buildDependents SKIPPED\\r\\n';; *) ${record.split("\n")[1]};; esac\n`,
  "bin/cargo": `#!/bin/sh\ncase "$1" in pkgid) echo 'path+file:///w/crates/foo#0.1.0';; tree) printf 'foo v0.1.0 (/w/crates/foo)\\nbar v0.1.0 (/w/crates/bar) (*)\\n';; *) ${record.split("\n")[1]};; esac\n`,
};

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function catalogDefault(profile: string, input: string): Promise<string> {
  const catalog = parse(await readFile(join(import.meta.dirname, "../../railguard.yaml"), "utf8")) as Record<string, unknown>;
  const find = (node: unknown): Record<string, { inputs: Record<string, { default: string[] }> }> | undefined => {
    if (node === null || typeof node !== "object") return undefined;
    const entries = node as Record<string, unknown>;
    if ("verification-profiles" in entries) return entries["verification-profiles"] as never;
    for (const value of Object.values(entries)) {
      const found = find(value);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return find(catalog)![profile]!.inputs[input]!.default[0]!;
}

/** Runs a profile's default command in `unit` and returns how the stand-in tools were called. */
async function calls(files: Readonly<Record<string, string>>, unit: string, profile: string, mode: "changed" | "script" = "changed"): Promise<string[]> {
  const repository = await createTempRepository({ ...tools, ...files });
  cleanup = repository.cleanup;
  const root = await realpath(repository.root);
  for (const tool of Object.keys(tools)) await chmod(join(root, tool), 0o755);
  execFileSync("git", ["init", "-q"], { cwd: root });
  const log = join(root, "calls.log");
  const environment = { PATH: `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`, RAILGUARD_TEST_LOG: log };
  const inputs = { test_command: [await catalogDefault(profile, "test_command")] };
  if (mode === "script") {
    await runFullCheck(join(root, unit), new CommandCheckProvider(new NodeProcessRunner()), "command", { params: { input: "test_command" }, inputs }, environment);
  } else {
    const request: CheckRequest = {
      repositoryRoot: root, unitRoot: unit, params: { input: "test_command" }, inputs,
      changes: { base: null, baseRef: null, files: new Map([[`${unit}/pom.xml`, "all" as const]]), deleted: [], staged: false },
    };
    await new CommandCheckProvider(new NodeProcessRunner(() => ({ ...process.env, ...environment }))).run("command", request);
  }
  return (await readFile(log, "utf8").catch(() => "")).trim().split("\n");
}

const pom = (...modules: string[]) => `<project><modules>${modules.map((module) => `\n  <module>${module}</module>`).join("")}\n</modules></project>\n`;

describe.skipIf(process.platform === "win32")("default commands of the Java and Rust profiles", () => {
  it("runs a Maven module from the reactor that lists it, with its dependents when judging a change", async () => {
    const reactor = { "pom.xml": pom("a", "b"), "a/pom.xml": pom(), "b/pom.xml": pom() };

    expect(await calls(reactor, "b", "java-quality")).toEqual(["-q -f ../pom.xml -pl b -am -amd test"]);
    expect(await calls(reactor, "b", "java-quality", "script")).toEqual(["-q -f ../pom.xml -pl b -am test"]);
  });

  it("finds the reactor through a directory without a pom and through nested aggregators", async () => {
    expect(await calls({ "pom.xml": pom("libs/core"), "libs/core/pom.xml": pom() }, "libs/core", "java-quality"))
      .toEqual(["-q -f ../../pom.xml -pl libs/core -am -amd test"]);
    expect(await calls({ "pom.xml": pom("mid"), "mid/pom.xml": pom("x"), "mid/x/pom.xml": pom() }, "mid/x", "java-quality"))
      .toEqual(["-q -f ../../pom.xml -pl mid/x -am -amd test"]);
  });

  it("runs a Maven project that no pom above it lists on its own", async () => {
    expect(await calls({ "pom.xml": pom("a"), "a/pom.xml": pom(), "tools/pom.xml": pom() }, "tools", "java-quality"))
      .toEqual(["-q -f ./pom.xml test"]);
    expect(await calls({ "pom.xml": pom("a"), "a/pom.xml": pom() }, ".", "java-quality")).toEqual(["-q -f ./pom.xml test"]);
  });

  it("runs the tests of the Gradle projects that the build's own plan names as dependents", async () => {
    const build = { "settings.gradle": "", "lib/build.gradle": "" };

    expect(await calls(build, "lib", "java-quality")).toEqual(["-q :app:test :lib:test"]);
    expect(await calls(build, "lib", "java-quality", "script")).toEqual(["-q test"]);
    // A build root runs only its own tasks; its projects are units of their own.
    expect(await calls({ ...build, "src/main/java/App.java": "" }, ".", "java-quality", "script")).toEqual(["-q :test"]);
  });

  it("tests a crate with the workspace crates that Cargo lists as depending on it", async () => {
    const workspace = { "Cargo.toml": "", "crates/foo/Cargo.toml": "" };

    expect(await calls(workspace, "crates/foo", "rust-quality")).toEqual(["test -p bar -p foo"]);
    expect(await calls(workspace, "crates/foo", "rust-quality", "script")).toEqual(["test"]);
  });
});
