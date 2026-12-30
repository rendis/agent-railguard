import { execFileSync, spawnSync } from "node:child_process";
import { chmod, readFile, realpath } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { NodeProcessRunner } from "../../src/adapters/platform/process/node-process-runner.js";
import { CommandCheckProvider } from "../../src/adapters/verification/command-check-provider.js";
import { componentRef } from "../../src/domain/shared/types.js";
import type { CheckRequest } from "../../src/domain/verification/checks.js";
import { renderVerifyScript } from "../../src/domain/verification/verify-script.js";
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
    `  metadata*)
    printf '{"packages":[{"name":"foo","version":"0.1.0","manifest_path":"%s/crates/foo/Cargo.toml"}' "$ws"
    if [ -n "$RAILGUARD_TEST_ROOT_PACKAGE" ]; then
      printf ',{"name":"app","version":"0.1.0","manifest_path":"%s/Cargo.toml"}' "$ws"
    fi
    printf '],"workspace_root":"%s"}' "$ws";;`,
    `  tree*) printf 'foo v0.1.0 (/w/crates/foo)\\nbar v0.1.0 (/w/crates/bar) (*)\\n';;`,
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

type Mode = "changed" | "script";

/**
 * Runs a profile's default test command in `unit` and returns how the stand-in tools were called:
 * for a change, or in the verify script.
 */
async function calls(
  files: Readonly<Record<string, string>>,
  unit: string,
  profile: string,
  mode: Mode = "changed",
  answers: Readonly<Record<string, string>> = {},
  command?: string,
): Promise<string[]> {
  const repository = await createTempRepository({ ...tools, ...files });
  cleanup = repository.cleanup;
  const root = await realpath(repository.root);
  for (const tool of Object.keys(tools)) await chmod(join(root, tool), 0o755);
  // The standalone script also has to locate the Maven reactor in an exported tree.
  if (mode === "changed") execFileSync("git", ["init", "-q"], { cwd: root });
  const log = join(root, "calls.log");
  const environment = {
    PATH: `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`, RAILGUARD_TEST_LOG: log, RAILGUARD_TEST_WORKSPACE: root, ...answers,
  };
  const { inputs: declared, checks } = await catalogProfile(profile);
  const inputs = { test_command: [command ?? declared.test_command!.default[0]!] };
  const params = checks.find((check) => check.params.input === "test_command")!.params;
  if (mode === "script") {
    await runFullCheck(join(root, unit), new CommandCheckProvider(new NodeProcessRunner()), "command", { params, inputs, unitRoot: unit }, environment);
  } else {
    const request: CheckRequest = {
      repositoryRoot: root, unitRoot: unit, params, inputs,
      changes: { base: null, baseRef: null, files: new Map([[`${unit}/pom.xml`, "all" as const]]), deleted: [], staged: false },
    };
    const result = await new CommandCheckProvider(new NodeProcessRunner(() => ({ ...process.env, ...environment }))).run("command", request);
    if (result.status === "failed") throw new Error(result.summary);
  }
  return (await readFile(log, "utf8").catch(() => "")).trim().split("\n");
}

const pom = (...modules: string[]) => `<project><modules>${modules.map((module) => `\n  <module>${module}</module>`).join("")}\n</modules></project>\n`;

const child = (parent: string) => `<project>\n  <parent>\n    <relativePath>${parent}</relativePath>\n  </parent>\n</project>\n`;

describe.skipIf(process.platform === "win32")("default commands of the Java and Rust profiles", () => {
  it("emits one standalone definition of each build helper across profiles and units", async () => {
    const provider = new CommandCheckProvider(new NodeProcessRunner());
    const steps = [];
    for (const profile of ["java-quality", "rust-quality"]) {
      const { checks, inputs } = await catalogProfile(profile);
      for (const { params } of checks) {
        const input = params.input!;
        const full = provider.full("command", { params, inputs: { [input]: inputs[input]!.default } });
        for (const unit of ["a", "b"]) steps.push({
          id: `${profile}/${input}@${unit}`, profile: componentRef(`verification-profile:${profile}`),
          check: input, kind: "command", stage: "check" as const, unit, full,
        });
      }
    }
    const script = renderVerifyScript(steps)!;
    for (const helper of ["railguard_cargo_package", "railguard_java_build", "nearest"]) {
      expect(script.split(`${helper}() {`)).toHaveLength(2);
    }
    expect(spawnSync("sh", ["-n"], { input: script }).status).toBe(0);
  });

  it("runs a Maven module from the reactor that lists it, with its dependents when judging a change", async () => {
    const reactor = { "pom.xml": pom("a", "b"), "a/pom.xml": pom(), "b/pom.xml": pom() };

    expect(await calls(reactor, "b", "java-quality")).toEqual(["-q -f ../pom.xml -pl b -am -amd test"]);
  });

  it("lets Maven select modules contributed by a profile", async () => {
    const reactor = {
      "pom.xml": `<project><profiles><profile><id>standard</id>
        <activation><activeByDefault>true</activeByDefault></activation>
        <modules><module>lib</module></modules>
      </profile></profiles></project>`,
      "lib/pom.xml": pom(),
    };
    expect(await calls(reactor, "lib", "java-quality")).toEqual(["-q -f ../pom.xml -pl lib -am -amd test"]);
    expect(await calls(reactor, "lib", "java-quality", "script")).toEqual(["-q -f ../pom.xml -pl lib validate"]);
  });

  it.each(["changed", "script"] as const)("ignores a commented Maven module in %s mode", async (mode) => {
    const build = {
      "pom.xml": '<project xmlns="http://maven.apache.org/POM/4.0.0"><modules><!-- <module>tools</module> --></modules></project>',
      "tools/pom.xml": pom(),
    };
    expect(await calls(build, "tools", "java-quality", mode))
      .toEqual([mode === "changed" ? "-q -f ./pom.xml -N test" : "-q -f ./pom.xml test"]);
  });

  it("preserves spaces in Maven reactor paths as single arguments", async () => {
    const argv = { "bin/mvn": record.replace("$*", "$@") };
    const nested = {
      ...argv, "pom.xml": pom("my libs"),
      "my libs/pom.xml": pom("\n  shared lib  \n").replace("<module>", "<module \n>"), "my libs/shared lib/pom.xml": pom(),
    };
    expect(await calls(nested, "my libs/shared lib", "java-quality"))
      .toEqual(["-q", "-f", "../../pom.xml", "-pl", "my libs/shared lib", "-am", "-amd", "test"]);
    const sibling = {
      ...argv, "build parent/pom.xml": pom("../other", "../shared lib"),
      "shared lib/pom.xml": child("  ../build parent/pom.xml  "),
    };
    expect(await calls(sibling, "shared lib", "java-quality"))
      .toEqual(["-q", "-f", "../build parent/pom.xml", "-pl", "../shared lib", "-am", "-amd", "test"]);
    expect(await calls(sibling, "shared lib", "java-quality", "script"))
      .toEqual(["-q", "-f", "../build parent/pom.xml", "-pl", "../shared lib", "validate"]);
    expect(await calls({ ...argv, "pom.xml": pom("shared lib"), "sharedlib/pom.xml": pom() }, "sharedlib", "java-quality"))
      .toEqual(["-q", "-f", "./pom.xml", "-N", "test"]);
  });

  it("reads Maven's namespaced modules and XML entities", async () => {
    const build = {
      "pom.xml": '<project xmlns="http://maven.apache.org/POM/4.0.0"><modules><module>./a&amp;b</module></modules></project>',
      "a&b/pom.xml": pom(),
    };
    expect(await calls(build, "a&b", "java-quality")).toEqual(["-q -f ../pom.xml -pl a&b -am -amd test"]);
  });

  it("fails if an aggregator cannot be read instead of silently running the unit alone", async () => {
    const build = { "pom.xml": "<project>", "lib/pom.xml": pom() };
    await expect(calls(build, "lib", "java-quality")).rejects.toThrow("test_command failed");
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
    expect(await calls(build, "lib", "java-quality", "script")).toEqual(["-q test"]);
  });

  it("passes each Gradle task as one argument even with spaces in the project name", async () => {
    const build = {
      "settings.gradle": "", "api/build.gradle": "",
      "bin/gradle": `#!/bin/sh
case "$*" in
  *--dry-run*) printf ':my app:buildDependents SKIPPED\\n:api:buildDependents SKIPPED\\n';;
  *) printf '%s\\n' "$@" > "$RAILGUARD_TEST_LOG";;
esac
`,
    };
    expect(await calls(build, "api", "java-quality")).toEqual(["-q", ":my app:test", ":api:test"]);
  });

  it.runIf(spawnSync("cargo", ["fmt", "--version"]).status === 0)("formats a Rust package offline without resolving dependencies", async () => {
    const repo = await createTempRepository({
      "Cargo.toml": '[package]\nname="sample"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nserde="1"\n',
      "src/lib.rs": "pub fn sample() {}\n",
    });
    cleanup = repo.cleanup;
    const profile = await catalogProfile("rust-quality");
    const params = profile.checks.find((check) => check.params.input === "format_command")!.params;
    const inputs = { format_command: profile.inputs.format_command!.default };
    const env = { CARGO_HOME: join(repo.root, "empty-cache"), CARGO_NET_OFFLINE: "true" };
    const provider = new CommandCheckProvider(new NodeProcessRunner(() => ({ ...process.env, ...env })));
    const result = await provider.run("command", {
      repositoryRoot: repo.root, unitRoot: ".", params, inputs,
      changes: { base: null, baseRef: null, files: new Map([["src/lib.rs", "all"]]), deleted: [], staged: false },
    });
    expect(result.status, result.details.join("\n")).toBe("passed");
    expect(await runFullCheck(repo.root, provider, "command", { params, inputs }, env)).toMatchObject({ code: 0 });
  });

  it.runIf(spawnSync("cargo", ["fmt", "--version"]).status === 0)("distinguishes escaped package paths from virtual Cargo roots", async () => {
    const repo = await createTempRepository({
      "real\troot/Cargo.toml": '[package]\nname="sample"\nversion="0.1.0"\nedition="2021"\n',
      "real\troot/src/lib.rs": "pub fn unformatted(  ){}\n",
      "virtual\troot/Cargo.toml": '[workspace]\nresolver="2"\n',
    });
    cleanup = repo.cleanup;
    const profile = await catalogProfile("rust-quality");
    const params = profile.checks.find((check) => check.params.input === "format_command")!.params;
    const inputs = { format_command: profile.inputs.format_command!.default };
    const env = { CARGO_NET_OFFLINE: "true" };
    const provider = new CommandCheckProvider(new NodeProcessRunner(() => ({ ...process.env, ...env })));
    const check = (repositoryRoot: string) => provider.run("command", {
      repositoryRoot, unitRoot: ".", params, inputs,
      changes: { base: null, baseRef: null, files: new Map([["Cargo.toml", "all"]]), deleted: [], staged: false },
    });
    const root = join(repo.root, "real\troot");
    expect((await check(root)).status).toBe("failed");
    expect(await runFullCheck(root, provider, "command", { params, inputs }, env))
      .toMatchObject({ code: 1, output: expect.stringContaining("unformatted") });
    expect(await check(join(repo.root, "virtual\troot")))
      .toMatchObject({ status: "skipped", summary: expect.stringContaining("virtual manifest") });
  });

  it("does not fall back to Cargo's default members when the package lookup fails", async () => {
    const workspace = { "Cargo.toml": "", "bin/cargo": "#!/bin/sh\ncase $1 in metadata) exit 1;; esac\n" };
    await expect(calls(workspace, ".", "rust-quality")).rejects.toThrow("test_command failed");
  });

  it("does not run an override after a Cargo metadata failure", async () => {
    const build = { "Cargo.toml": "", "bin/cargo": "#!/bin/sh\nexit 1\n" };
    await expect(calls(build, ".", "rust-quality", "changed", {}, "true")).rejects.toThrow();
  });

  it.runIf(spawnSync("cargo", ["--version"]).status === 0)("selects the Cargo package by manifest, ignoring target and metadata names", async () => {
    const workspace = 'root "quoted"\tspace';
    const unit = `${workspace}/member`;
    const repo = await createTempRepository({
      [`${workspace}/Cargo.toml`]: '[workspace]\nmembers=["member", "other"]\ndefault-members=["other"]\nresolver="2"\n[workspace.package]\nversion="1.2.3"\n',
      [`${unit}/Cargo.toml`]: '[package]\nname="my-crate"\nversion.workspace=true\n[lib]\nname="different_target"\n[package.metadata]\nname="decoy"\nversion="9.9.9"\nmanifest_path="wrong"\n',
      [`${unit}/src/lib.rs`]: "",
      [`${workspace}/other/Cargo.toml`]: '[package]\nname="other"\nversion="0.1.0"\n',
      [`${workspace}/other/src/lib.rs`]: "",
    });
    cleanup = repo.cleanup;
    const { checks } = await catalogProfile("rust-quality");
    const params = checks.find((check) => check.params.input === "test_command")!.params;
    const inputs = { test_command: ['test "$crate" = my-crate@1.2.3'] };
    const env = { CARGO_NET_OFFLINE: "true" };
    const provider = new CommandCheckProvider(new NodeProcessRunner(() => ({ ...process.env, ...env })));
    const result = await provider.run("command", {
      repositoryRoot: repo.root, unitRoot: unit, params, inputs,
      changes: { base: null, baseRef: null, files: new Map([[`${unit}/Cargo.toml`, "all"]]), deleted: [], staged: false },
    });
    expect(result.status, result.details.join("\n")).toBe("passed");
    expect(await runFullCheck(join(repo.root, unit), provider, "command", { params, inputs }, env)).toMatchObject({ code: 0 });
  });

  it.runIf(spawnSync("cargo", ["--version"]).status === 0)("tests the root crate even when Cargo defaults to a different member", async () => {
    const repository = await createTempRepository({
      "Cargo.toml": '[package]\nname="shared"\nversion="0.1.0"\nedition="2021"\n[workspace]\nmembers=["consumer"]\ndefault-members=["consumer"]\n',
      "src/lib.rs": '#[test] fn root_regression() { panic!("root regression"); }\n',
      "consumer/Cargo.toml": '[package]\nname="consumer"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nshared={path=".."}\n',
      "consumer/src/lib.rs": "",
    });
    cleanup = repository.cleanup;
    const profile = await catalogProfile("rust-quality");
    const params = profile.checks.find((check) => check.params.input === "test_command")!.params;
    const inputs = { test_command: profile.inputs.test_command!.default };
    const provider = new CommandCheckProvider(new NodeProcessRunner());
    const result = await provider.run("command", {
      repositoryRoot: repository.root, unitRoot: ".", params, inputs,
      changes: { base: null, baseRef: null, files: new Map([["src/lib.rs", "all"]]), deleted: [], staged: false },
    });
    expect(result.status).toBe("failed");
    expect(result.details.join("\n")).toContain("root_regression");
    expect(await runFullCheck(repository.root, provider, "command", { params, inputs }))
      .toMatchObject({ code: 1, output: expect.stringContaining("root_regression") });
  });

  it.each(["echo ':lib:buildDependents SKIPPED'; exit 1", "echo 'unknown plan format'"])(
    "fails instead of testing only the local Gradle project when the plan is unreliable (%s)",
    async (plan) => {
      const build = {
        "settings.gradle": "", "lib/build.gradle": "",
        "bin/gradle": `#!/bin/sh\ncase "$*" in *--dry-run*) ${plan};; *) exit 0;; esac\n`,
      };
      await expect(calls(build, "lib", "java-quality")).rejects.toThrow("test_command failed");
    },
  );

  it("tests a crate alone, and with the workspace crates that Cargo lists as depending on it when judging a change", async () => {
    const workspace = { "Cargo.toml": "", "crates/foo/Cargo.toml": "" };

    expect(await calls(workspace, "crates/foo", "rust-quality")).toEqual(["test -p bar@0.1.0 -p foo@0.1.0"]);
    expect(await calls(workspace, "crates/foo", "rust-quality", "script")).toEqual(["test -p foo@0.1.0"]);
  });

  it("runs nothing at a Cargo workspace root that holds no crate, and the root's own crate where it holds one", async () => {
    const workspace = { "Cargo.toml": "", "crates/foo/Cargo.toml": "" };
    const rootPackage = { RAILGUARD_TEST_ROOT_PACKAGE: "1" };

    expect(await calls(workspace, ".", "rust-quality")).toEqual([""]);
    expect(await calls(workspace, ".", "rust-quality", "script")).toEqual([""]);
    expect(await calls(workspace, ".", "rust-quality", "script", rootPackage)).toEqual(["test -p app@0.1.0"]);
    // The skip belongs to the default command: a project's own command still runs at that root.
    expect(await calls(workspace, ".", "rust-quality", "script", {}, "cargo deny check")).toEqual(["deny check"]);
  });
});

describe.skipIf(process.platform === "win32")("default commands of the TypeScript profiles", () => {
  const stand = (exit = 0) => `#!/bin/sh\nprintf '%s\\n' "\${0##*/} $*"\nexit ${exit}\n`;

  async function run(files: Readonly<Record<string, string>>, unit: string, profile: string, input: string) {
    const names = Object.keys(files).filter((path) => path.startsWith("node_modules/.bin/"));
    const repo = await createTempRepository(files);
    cleanup = repo.cleanup;
    const root = await realpath(repo.root);
    for (const name of names) await chmod(join(root, name), 0o755);
    const { inputs: declared, checks } = await catalogProfile(profile);
    const params = checks.find((check) => check.params.input === input)!.params;
    const result = await runFullCheck(join(root, unit), new CommandCheckProvider(new NodeProcessRunner()), "command", {
      params, inputs: { [input]: declared[input]!.default }, unitRoot: unit,
    });
    if ("skipped" in result) throw new Error(result.skipped);
    return { ...result, output: result.output.replaceAll(root, "ROOT") };
  }

  it("lints with the tool the project configures", async () => {
    const tools = { "node_modules/.bin/eslint": stand(), "node_modules/.bin/oxlint": stand(1) };
    const lint = (files: Readonly<Record<string, string>>) => run({ ...tools, ...files }, ".", "typescript-quality", "lint_command");

    expect(await lint({ "eslint.config.js": "" })).toMatchObject({ code: 0, output: expect.stringContaining("eslint .") });
    expect(await lint({ ".oxlintrc.json": "{}" })).toMatchObject({ code: 1, output: expect.stringContaining("oxlint") });
    // Projects that run both let ESLint decide, which loads eslint-plugin-oxlint.
    expect(await lint({ ".oxlintrc.json": "{}", "eslint.config.ts": "" })).toMatchObject({ code: 0, output: expect.stringContaining("eslint .") });
  });

  it("tests with the runner the project has, and with Vitest when it has both or none", async () => {
    const test = (...tools: string[]) => run(Object.fromEntries(["package.json", ...tools.map((tool) => `node_modules/.bin/${tool}`)]
      .map((path) => [path, path === "package.json" ? "{}" : stand()])), ".", "typescript-quality", "test_command");

    expect(await test("jest")).toMatchObject({ code: 0, output: expect.stringMatching(/^jest $/mu) });
    expect(await test("vitest")).toMatchObject({ code: 0, output: expect.stringMatching(/^vitest run$/mu) });
    expect(await test("jest", "vitest")).toMatchObject({ code: 0, output: expect.stringMatching(/^vitest run$/mu) });
    expect((await test()).output).toContain("vitest is not installed in this project");
  });

  it("judges unused code of a workspace package from the workspace root", async () => {
    const scope = "--no-progress --include files,dependencies,exports";
    const knip = { "node_modules/.bin/knip": stand() };
    const unused = (files: Readonly<Record<string, string>>, unit: string) => run({ ...knip, ...files }, unit, "typescript-dead-code", "dead_code_command");

    expect((await unused({ "package.json": "{}" }, ".")).output).toBe(`knip ${scope}\n`);
    const workspace = { "package.json": '{ "workspaces": ["packages/*"] }', "packages/a/package.json": "{}" };
    expect((await unused(workspace, ".")).output).toBe(`knip ${scope}\n`);
    expect((await unused(workspace, "packages/a")).output).toBe(`knip ${scope} --directory ROOT --workspace packages/a\n`);
    expect((await unused({ "pnpm-workspace.yaml": "", "apps/b/package.json": "{}" }, "apps/b")).output)
      .toBe(`knip ${scope} --directory ROOT --workspace apps/b\n`);
    expect(await unused({ "node_modules/.bin/knip": stand(1) }, ".")).toMatchObject({ code: 1 });
  });
});

describe.skipIf(process.platform === "win32")("Java static analysis", () => {
  it.each([[0, "passed"], [1, "failed"]] as const)("limits SpotBugs to likely bugs and accepts modules without classes (exit %i)", async (status, expected) => {
    const repository = await createTempRepository({
      "pom.xml": pom(),
      "bin/mvn": `#!/bin/sh\nfor argument; do case "$argument" in *includeFilterFile=*) cat "\${argument#*=}";; esac; done\necho "$*"\nexit ${status}\n`,
    });
    cleanup = repository.cleanup;
    const root = await realpath(repository.root);
    await chmod(join(root, "bin/mvn"), 0o755);
    execFileSync("git", ["init", "-q"], { cwd: root });
    const { inputs: declared, checks } = await catalogProfile("java-assurance");
    const params = checks.find((check) => check.params.input === "analysis_command")!.params;
    const environment = { PATH: `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}` };
    const provider = new CommandCheckProvider(new NodeProcessRunner(() => ({ ...process.env, ...environment })));
    const inputs = { analysis_command: declared.analysis_command!.default };

    const result = await provider.run("command", {
      repositoryRoot: root, unitRoot: ".", params, inputs,
      changes: { base: null, baseRef: null, files: new Map([["src/main/java/A.java", "all" as const]]), deleted: [], staged: false },
    });

    expect(result.status).toBe(expected);
    if (status === 0) return;
    const output = result.details.join("\n");
    expect(output).toContain('category="CORRECTNESS,MT_CORRECTNESS"');
    expect(output).toContain("compile com.github.spotbugs:spotbugs-maven-plugin:check -Dspotbugs.threshold=High");
    expect(output).toContain("-Dspotbugs.noClassOk=true");
  });
});

describe.skipIf(process.platform === "win32")("vulnerable dependency checks", () => {
  const lockfiles = { typescript: "package-lock.json", python: "uv.lock", rust: "Cargo.lock", java: "gradle.lockfile" };

  async function audit(stack: keyof typeof lockfiles, files: Record<string, string>, unit: string, changed: string, status = 0) {
    const repository = await createTempRepository({
      "bin/osv-scanner": `#!/bin/sh\nfor last; do :; done\necho "scanned $last"\nexit ${status}\n`, ...files, [`${unit}/kept`]: "",
    });
    cleanup = repository.cleanup;
    const root = await realpath(repository.root);
    await chmod(join(root, "bin/osv-scanner"), 0o755);
    execFileSync("git", ["init", "-q"], { cwd: root });
    const { inputs: declared, checks } = await catalogProfile(`${stack}-assurance`);
    const params = checks.find((check) => check.params.input === "audit_command")!.params;
    const environment = { ...process.env, PATH: `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}` };
    return await new CommandCheckProvider(new NodeProcessRunner(() => environment)).run("command", {
      repositoryRoot: root, unitRoot: unit, params, inputs: { audit_command: declared.audit_command!.default }, inheritedChange: true,
      changes: { base: null, baseRef: null, files: new Map([[changed, "all" as const]]), deleted: [], staged: false },
    });
  }

  it.each(Object.entries(lockfiles))("scans the %s lockfile kept above the unit and fails on a finding", async (stack, lockfile) => {
    const result = await audit(stack as keyof typeof lockfiles, { [lockfile]: "" }, "packages/a", lockfile, 1);
    expect(result.status).toBe("failed");
    expect(result.details.join("\n")).toContain(`/${lockfile}`);
    expect(result.details.join("\n")).not.toContain("packages/a");
  });

  it("passes on a clean lockfile and skips changes that touch none", async () => {
    expect((await audit("typescript", { "package-lock.json": "" }, "a", "package-lock.json")).status).toBe("passed");
    await cleanup?.();
    expect(await audit("typescript", { "package-lock.json": "" }, "a", "a/index.ts", 1)).toMatchObject({
      status: "skipped", summary: "No file it judges changed",
    });
  });

  it("reports a scan that could not finish as a failure, not as a missing tool", async () => {
    const result = await audit("rust", { "Cargo.lock": "" }, "a", "Cargo.lock", 127);
    expect(result.status).toBe("failed");
    expect(result.details.join("\n")).toContain("could not scan");
  });
});
