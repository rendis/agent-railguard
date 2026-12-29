import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import {
  changedFilesInUnit,
  completeStdout,
  processDetails,
  deletedFilesInUnit,
  isLineChanged,
  type ChangedLines,
  type CheckOutcome,
  type CheckProvider,
  type CheckRequest,
  type FullCheck,
  type FullCheckRequest,
  type MissingTool,
  type ProcessOptions,
  type ProcessResult,
  type ProcessRunner,
} from "../../../domain/verification/checks.js";
import {
  belowThreshold,
  changedLineCoverage,
  coverageLimits,
  coveragePercent,
  lineRanges,
} from "../../../domain/verification/coverage.js";
import { withCheckout } from "../../platform/git/node-change-set-reader.js";
import { runShell } from "../../platform/process/posix-shell.js";
import coverageFiles from "./coverage-files.sh";
import { coverProfileLines, isGeneratedGoSource, parseCoverProfile } from "./go-coverage.js";
import {
  cleanGoPattern, deadcodeModule, goE2eRunner, goFullCheck, goImportsCheck, golangciWait, goScopeDirectories, goScopeElsewhere,
  goScopeMissing, gremlinsTooOld, gremlinsVersion, oldGremlins, sharedToolModfile, noGoBranches, noProgram,
} from "./go-full-checks.js";
import { classifyLint, isCompileError, newLintIssues, parseLintReport, type LintIssue } from "./go-lint.js";

const minute = 60_000;
const golangciConfigs = [".golangci.yml", ".golangci.yaml", ".golangci.toml", ".golangci.json"];

/**
 * Go implementations of the verification check kinds declared by the catalog: `run` judges only
 * what a change touched; `full` is the shell that judges a whole module in the verify script.
 */
export class GoCheckProvider implements CheckProvider {
  public readonly kinds = [
    "go-format",
    "go-vet",
    "go-test",
    "go-mod-verify",
    "golangci-lint",
    "go-coverage",
    "govulncheck",
    "go-fuzz",
    "go-mutation",
    "go-e2e",
    "go-imports",
    "go-deadcode",
  ] as const;

  public constructor(private readonly process: ProcessRunner) {}

  public full(kind: string, request: FullCheckRequest): FullCheck {
    return goFullCheck(kind, request);
  }

  public async missing(kind: string, request: CheckRequest): Promise<MissingTool | null> {
    const tool = pinnedTools[kind];
    return tool === undefined ? null : await new GoUnit(request, this.process).missing(tool);
  }

  public async run(kind: string, request: CheckRequest): Promise<CheckOutcome> {
    const unit = new GoUnit(request, this.process);
    switch (kind) {
      case "go-format":
        return await unit.format();
      case "go-vet":
        return await unit.vet();
      case "go-test":
        return await unit.test(request.params.race === true);
      case "go-mod-verify":
        return await unit.modVerify();
      case "golangci-lint":
        return await unit.lint();
      case "go-coverage":
        return await unit.coverage();
      case "govulncheck":
        return await unit.vulnerabilities();
      case "go-fuzz":
        return await unit.fuzz();
      case "go-mutation":
        return await unit.mutation();
      case "go-e2e":
        return await unit.e2e();
      case "go-imports":
        return await unit.imports();
      case "go-deadcode":
        return await unit.deadCode();
      default:
        return unavailable(`Unknown Go check kind ${kind}`);
    }
  }
}

/** The checks whose tool the module pins, by kind. */
const pinnedTools: Readonly<Record<string, string>> = { "golangci-lint": "golangci-lint", govulncheck: "govulncheck", "go-mutation": "gremlins" };

class GoUnit {
  readonly #request: CheckRequest;
  readonly #process: ProcessRunner;
  readonly #dir: string;
  readonly #changed: ReadonlyMap<string, ChangedLines>;
  readonly #deleted: readonly string[];
  readonly #coveredPackages = new Set<string>();
  readonly #corePackages = new Set<string>();
  readonly #successfulBuilds = new Set<string>();

  public constructor(request: CheckRequest, process: ProcessRunner) {
    this.#request = request;
    this.#process = process;
    this.#dir = request.unitRoot === "." ? request.repositoryRoot : join(request.repositoryRoot, request.unitRoot);
    this.#changed = changedFilesInUnit(request.changes, request.unitRoot);
    this.#deleted = deletedFilesInUnit(request.changes, request.unitRoot);
  }

  public async missing(name: string): Promise<MissingTool | null> {
    const tool = await this.#tool(name);
    return tool.status === "ready" ? null : { tool: name, action: `${tool.outcome.details.join(". ")}.` };
  }

  public async format(): Promise<CheckOutcome> {
    const files = this.#changedGoFiles();
    if (files.length === 0) return skipped("No Go file changed");
    const unformatted: string[] = [];
    for (const batch of chunks(files, 200)) {
      const result = await this.#run("gofmt", ["-l", ...batch], 5 * minute);
      if (result.exitCode !== 0) return failed("gofmt could not read the sources", processDetails(result));
      unformatted.push(...lines(completeStdout(result, "The gofmt file list")).filter((file) => !ignoredByGo(file)));
    }
    return unformatted.length === 0
      ? passed(`${files.length} Go file(s) formatted`)
      : failed(`${unformatted.length} Go file(s) need gofmt`, unformatted.map((file) => `gofmt -w ${file}`));
  }

  /** A production change can break an unchanged, tagged test in the same package. */
  public async vet(): Promise<CheckOutcome> {
    const patterns = this.#packagePatterns();
    const vetted: string[] = [];
    for (const tags of ["", ...this.#input("build_tags", []).filter(value => value !== "none")]) {
      const packages = (await this.#listPackages(patterns, tags)).map(packagePattern);
      if (!packages.length) continue;
      const label = describePackages(packages) + (tags ? ` with -tags=${tags}` : "");
      const result = await this.#run("go", ["vet", ...(tags ? [`-tags=${tags}`] : []), ...packages], 10 * minute);
      if (result.exitCode !== 0) return failed(`go vet reported problems in ${label}`, processDetails(result));
      vetted.push(label);
    }
    return vetted.length ? passed(`go vet passed for ${vetted.join("; ")}`) : skipped("No Go package changed");
  }

  public async test(race: boolean): Promise<CheckOutcome> {
    const packages = (await this.#listPackages(this.#packagePatterns())).map(packagePattern);
    if (packages.length === 0) return skipped("No Go package changed");
    const flags = race ? ["-race", "-shuffle=on"] : [];
    const result = await this.#run("go", ["test", "-count=1", ...flags, ...packages], 30 * minute);
    const label = race ? "Race-enabled tests" : "Tests";
    return result.exitCode === 0
      ? passed(`${label} passed for ${describePackages(packages)}`)
      : failed(`${label} failed for ${describePackages(packages)}`, processDetails(result));
  }

  public async modVerify(): Promise<CheckOutcome> {
    if (!this.#dependenciesChanged()) return skipped("go.mod and go.sum unchanged");
    const result = await this.#run("go", ["mod", "verify"], 10 * minute);
    return result.exitCode === 0 ? passed("Module checksums verified") : failed("go mod verify failed", processDetails(result));
  }

  public async lint(): Promise<CheckOutcome> {
    if (this.#changedGoFiles().length === 0) return skipped("No Go file changed");
    const shared = this.#request.sharedConfiguration;
    const config = golangciConfigs.find((name) => existsSync(join(this.#dir, name))) ??
      (shared === undefined ? undefined : golangciConfigs.map((name) => join(shared, name)).find((path) => existsSync(path)));
    if (config === undefined) {
      return unavailable(
        "No golangci-lint configuration in the module root",
        ["Create .golangci.yml (the configure-go-quality skill provides the default)."],
      );
    }
    const tool = await this.#tool("golangci-lint");
    if (tool.status !== "ready") return tool.outcome;
    const base = this.#request.changes.base;
    if (base === null) {
      const result = await this.#run("go", [...tool.prefix, "golangci-lint", "run", golangciWait, "--config", config, "./..."], 15 * minute);
      return result.exitCode === 0
        ? passed("golangci-lint found no issue")
        : failed("golangci-lint reported issues", processDetails(result));
    }
    const current = await this.#lintIssues(this.#dir, tool.modfile, config, ["./..."]);
    if (!Array.isArray(current)) {
      return /unknown flag/u.test(processDetails(current).join("\n"))
        ? unavailable("golangci-lint is older than 2.1", ["Pin golangci-lint 2.1 or later.", ...processDetails(current)])
        : failed("golangci-lint could not judge the module", processDetails(current));
    }
    const { introduced, elsewhere } = classifyLint(current, this.#changed, this.#deleted);
    const known = elsewhere.length === 0 ? [] : await this.#baseLintIssues(base, tool.modfile, config, elsewhere);
    const issues = [...introduced, ...(known === null ? [] : newLintIssues(elsewhere, known, this.#changed))]
      .map(({ file, line, column, text, linter }) => `${posix.join(this.#request.unitRoot, file)}:${line}:${column}: ${text} (${linter})`)
      .sort();
    const unknown = known === null
      ? `. ${elsewhere.length} on other lines of the changed packages could not be compared, because the base does not lint on its own`
      : "";
    return issues.length === 0
      ? passed(`golangci-lint found no new issue${unknown}`)
      : failed(`golangci-lint reported ${issues.length} issue(s) introduced by this change${unknown}`, issues);
  }

  /** What the linter already said, before the change, of the packages that `issues` belong to. */
  async #baseLintIssues(base: string, modfile: string, config: string, issues: readonly LintIssue[]): Promise<readonly LintIssue[] | null> {
    return await withCheckout(this.#request.repositoryRoot, base, async (checkout) => {
      const dir = join(checkout, this.#request.unitRoot);
      const packages = [...new Set(issues.map(({ file }) => posix.dirname(file)))].filter((name) => existsSync(join(dir, name)));
      if (packages.length === 0) return [];
      // Both sides answer to today's linter and rules: enabling a rule does not make old code new.
      if (!isAbsolute(config)) await copyFile(join(this.#dir, config), join(dir, config));
      // Without paths in the build, Go reuses what it compiled for the base in an earlier temporary directory.
      const flags = completeStdout(await this.#run("go", ["env", "GOFLAGS"], minute), "The Go flags").trim();
      const known = await this.#lintIssues(dir, resolve(this.#dir, modfile), config, packages.map(packagePattern), {
        GOFLAGS: `${flags} -trimpath`.trim(),
      });
      return !Array.isArray(known) || known.some(isCompileError) ? null : known;
    });
  }

  /** Every finding, or the run that could not produce them. The limits and the one-per-line rule would hide new ones behind old ones. */
  async #lintIssues(
    dir: string, modfile: string, config: string, patterns: readonly string[], env?: Readonly<Record<string, string>>,
  ): Promise<LintIssue[] | ProcessResult> {
    const scratch = await mkdtemp(join(tmpdir(), "railguard-lint-"));
    try {
      const report = join(scratch, "report.json");
      const result = await this.#process.run("go", [
        "tool", `-modfile=${modfile}`, "golangci-lint", "run", golangciWait, "--config", config, "--path-mode=abs", "--issues-exit-code=0",
        "--max-issues-per-linter=0", "--max-same-issues=0", "--uniq-by-line=false", `--output.json.path=${report}`, ...patterns,
      ], { ...this.#options(15 * minute, env), cwd: dir });
      if (result.exitCode !== 0) return result;
      const real = await realpath(dir);
      const content = await readFile(report, "utf8").catch(() => "");
      const issues = await parseLintReport(content, async (file) =>
        relative(real, await realpath(resolve(dir, file)).catch(() => file)).replaceAll(sep, "/"));
      return issues === null ? result : [...issues];
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  public async coverage(): Promise<CheckOutcome> {
    const limits = coverageLimits(this.#request);
    if (limits.branch !== null) return unavailable(noGoBranches);
    const productionSources = [...this.#changed].filter(([file]) => isProductionGoFile(file));
    if (productionSources.length === 0) return skipped("No production Go file changed");
    // Generated code (https://go.dev/s/generatedcode) is not held to changed-line coverage, but it is
    // listed so nothing leaves the measurement silently.
    const generated = new Set<string>();
    for (const [file] of productionSources) {
      if (await this.#isGenerated(file)) generated.add(file);
    }
    const generatedDetails = [...generated].sort()
      .map((file) => `${posix.join(this.#request.unitRoot, file)}: skipped, generated code`);
    const changedSources = new Map(productionSources.filter(([file]) => !generated.has(file)));
    if (changedSources.size === 0) {
      return { status: "skipped", summary: `Only generated Go files changed; ${generated.size} skipped`, details: generatedDetails };
    }
    const modulePath = await this.#modulePath();
    if (modulePath === null) return unavailable("go.mod has no module directive");
    const scratch = await mkdtemp(join(tmpdir(), "railguard-coverage-"));
    try {
      const profilePath = join(scratch, "coverage.out");
      const coverPackages = [...new Set([
        ...this.#input("core_cover_packages", ["./internal/core/..."]),
        ...this.#input("overall_cover_packages", ["./cmd/...", "./internal/..."]),
      ])];
      const testPackages = this.#input("test_packages", ["./..."]);
      const selection = await this.#affectedTestPackages(testPackages, coverPackages, [...changedSources.keys()], modulePath);
      const result = await this.#run("go", [
        "test", "-count=1", "-covermode=set", `-coverpkg=${coverPackages.join(",")}`,
        `-coverprofile=${profilePath}`, ...selection.packages,
      ], 30 * minute);
      let profile: string;
      try {
        profile = await readFile(profilePath, "utf8");
      } catch {
        return failed("Tests did not produce a coverage profile", processDetails(result));
      }
      const lines = coverProfileLines(parseCoverProfile(profile, modulePath).filter(block => changedSources.has(block.file)));
      const unitPath = (file: string) => posix.join(this.#request.unitRoot, file);
      const unmeasured = [...changedSources.keys()].filter(file => !lines.has(file)).sort();
      const absent = unmeasured.filter(file => this.#coveredPackages.has(packageDirectory(file)));
      if (result.exitCode === 0) {
        for (const id of selection.builds) this.#successfulBuilds.add(id);
      } else if (absent.length) {
        return failed("Coverage of changed files could not be measured", [
          ...absent.map((file) => `${unitPath(file)}: its package did not build or its tests did not run`),
          ...processDetails(result),
        ]);
      }
      const evidence = await this.#fillCoverageGaps(lines, modulePath, changedSources, unmeasured, coverPackages, testPackages, scratch);
      if ("status" in evidence) return evidence;
      const { ran, warnings, failures } = evidence;
      if (result.exitCode !== 0) warnings.unshift("Some tests failed; coverage only counts the tests that ran.");
      const outside = unmeasured.filter(file => !this.#coveredPackages.has(packageDirectory(file)))
        .map(file => `${unitPath(file)}: not measured, outside core_cover_packages and overall_cover_packages`);
      const isCore = (file: string) => this.#corePackages.has(packageDirectory(file));
      const core = changedLineCoverage(lines, changedSources, isCore);
      const other = changedLineCoverage(lines, changedSources, (file) => !isCore(file));
      const problems = [
        ...belowThreshold("changed core lines", core, limits.core),
        ...belowThreshold("changed lines", other, limits.other),
      ];
      const uncovered = [...core.uncovered, ...other.uncovered]
        .map(([file, missing]) => `${unitPath(file)}: uncovered lines ${lineRanges(missing)}`);
      const summary = `Changed-line coverage: core ${coveragePercent(core)}, other ${coveragePercent(other)}` +
        (outside.length === 0 ? "" : `; ${outside.length} changed file(s) not measured`) +
        (generated.size === 0 ? "" : `; ${generated.size} generated file(s) skipped`);
      const suites = ran.length === 0 ? "" : `; with ${ran.map((tags) => `-tags=${tags}`).join(", ")}`;
      return problems.length === 0 && result.exitCode === 0
        ? passed(summary + suites, [...outside, ...generatedDetails, ...warnings])
        : failed(summary + suites, [...problems, ...uncovered, ...outside, ...generatedDetails, ...warnings, ...failures]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  /** Only successful tagged suites can fill gaps left by the ordinary test graph. */
  async #fillCoverageGaps(
    coverage: Map<string, Map<number, number>>,
    modulePath: string,
    changed: ReadonlyMap<string, ChangedLines>,
    unmeasured: readonly string[],
    coverPackages: readonly string[],
    testPackages: readonly string[],
    scratch: string,
  ): Promise<CheckOutcome | { ran: string[]; warnings: string[]; failures: string[] }> {
    const ran: string[] = [], warnings: string[] = [], failures: string[] = [];
    const missing = new Set<string>();
    const paths = join(scratch, "unmeasured");
    for (const tags of ["", ...this.#input("build_tags", []).filter((value) => value !== "none")]) {
      // An absent file can be inactive, declaration-only or outside the test graph.
      // Only the last case requires more tests. The common path does not probe Go.
      const pending = unmeasured.filter(file => !coverage.has(file) && !missing.has(file));
      if (pending.length) {
        await writeFile(paths, pending.map(file => `${modulePath}/${file}\n`).join(""));
        const probe = await runShell(this.#process, `${coverageFiles}\nrailguard_go_coverage_files "$@"`, this.#options(5 * minute), [
          modulePath, "changed", paths, ...(tags ? [`-tags=${tags}`] : []), ...coverPackages,
        ]);
        if (probe.exitCode !== 0) return failed("Could not inspect changed Go sources", processDetails(probe));
        for (const file of lines(completeStdout(probe, "The missing Go sources"))) missing.add(file);
      }
      if (!tags) continue;
      const gaps = [...missing, ...changedLineCoverage(coverage, changed, () => true).uncovered.keys()];
      if (!gaps.length) {
        if (!pending.length) break;
        continue;
      }
      const { packages, builds } = await this.#affectedTestPackages(testPackages, coverPackages, gaps, modulePath, tags);
      if (packages.length === 0) continue;
      const path = join(scratch, `coverage-${ran.length}.out`);
      const result = await this.#run("go", [
        "test", "-count=1", "-covermode=set", `-tags=${tags}`, `-coverpkg=${coverPackages.join(",")}`,
        `-coverprofile=${path}`, ...packages,
      ], 30 * minute);
      ran.push(tags);
      if (result.exitCode !== 0) {
        warnings.push(`Tests with -tags=${tags} failed or could not start; their coverage counts nothing.`);
        failures.push(...processDetails(result));
        continue;
      }
      const added = parseCoverProfile(await readFile(path, "utf8"), modulePath).filter(block => changed.has(block.file));
      coverProfileLines(added, coverage);
      for (const id of builds) this.#successfulBuilds.add(id);
      for (const block of added) missing.delete(block.file);
    }
    if (missing.size) {
      return failed("Coverage of changed files could not be measured", [
        ...[...missing].sort().map(file => `${posix.join(this.#request.unitRoot, file)}: not in the coverage profile. Include its package in test_packages.`),
        ...warnings, ...failures,
      ]);
    }
    return { ran, warnings, failures };
  }

  /** Go resolves all three sets of patterns in one listing, including interior wildcards. */
  async #affectedTestPackages(
    tests: readonly string[], cover: readonly string[], files: readonly string[], modulePath: string, tags?: string,
  ) {
    const core = this.#input("core_packages", []).map(pattern => {
      const name = cleanGoPattern(pattern);
      return name === "." || name.startsWith("./") || moduleDirectory(name, modulePath) !== null ? name : "./" + name;
    });
    const testPatterns = tests.map(cleanGoPattern);
    const coverPatterns = cover.map(cleanGoPattern);
    const patterns = [...new Set([...testPatterns, ...coverPatterns, ...core])];
    const changed = new Set(files.map(file => posix.join(modulePath, packageDirectory(file))));
    const variants = this.#input("build_tags", []).some(tag => tag !== "none");
    const format = `{{.ImportPath}}\t{{.BuildID}}\t{{join .Match " "}}\t{{if and (not .ForTest) (eq .Name "main")}}{{join .Deps ","}}{{end}}`;
    const result = await this.#run("go", [
      "list", "-e", "-test", ...(variants ? ["-deps", "-export"] : []),
      ...(tags ? [`-tags=${tags}`] : []), "-f", format, ...patterns,
    ], 5 * minute);
    if (result.exitCode !== 0) throw new Error("go list failed. " + processDetails(result).join("\n"));
    const included = new Set<string>(), affected = new Set<string>();
    const ids = new Map<string, string>();
    const builds: string[] = [];
    for (const row of lines(completeStdout(result, "The Go test graph"))) {
      const [pkg = "", id = "", matches = "", deps = ""] = row.split("\t");
      if (id) ids.set(pkg, id);
      const dir = moduleDirectory(pkg, modulePath);
      if (dir === null || pkg.includes(" ")) continue;
      const match = matches.split(" ");
      const selected = (pattern: string) => match.includes(pattern);
      if (coverPatterns.some(selected)) this.#coveredPackages.add(dir);
      if (core.some(selected)) this.#corePackages.add(dir);
      if (testPatterns.some(selected)) {
        included.add(pkg);
        if (!tags && changed.has(pkg)) affected.add(pkg);
      }
      if (!pkg.endsWith(".test") || !deps) continue;
      const target = pkg.slice(0, -".test".length);
      if (!included.has(target)) continue;
      const linked = deps.split(",");
      if (!linked.some(dep => changed.has(dep.replace(/ \[.*$/u, "")))) continue;
      // Go emits dependencies before their test binary. Compare compiled inputs,
      // including cgo flags. Missing IDs or failed runs never suppress another suite.
      if (variants && linked.every(dep => dep === "unsafe" || ids.has(dep))) {
        const build = JSON.stringify([target, ...linked.map(dep => [dep, ids.get(dep)])]);
        if (this.#successfulBuilds.has(build)) continue;
        builds.push(build);
      }
      affected.add(target);
    }
    return { packages: !tags && !affected.size ? tests : [...affected].sort(), builds };
  }

  public async vulnerabilities(): Promise<CheckOutcome> {
    if (!this.#dependenciesChanged()) return skipped("go.mod and go.sum unchanged");
    const tool = await this.#tool("govulncheck");
    if (tool.status !== "ready") return tool.outcome;
    const result = await this.#run("go", [...tool.prefix, "govulncheck", "./..."], 15 * minute);
    return result.exitCode === 0
      ? passed("No reachable known vulnerability")
      : failed("govulncheck reported reachable vulnerabilities", processDetails(result));
  }

  public async fuzz(): Promise<CheckOutcome> {
    const cases = this.#input("cases", ["disabled"]).filter((value) => value !== "disabled");
    if (cases.length === 0) return skipped("No fuzz case configured");
    const changedPackages = new Set(this.#changedGoFiles().map(packageDirectory));
    const selected = cases
      .map((value) => {
        const [pkg, target, duration] = value.split(":");
        return { pkg: pkg!, target: target!, duration: duration! };
      })
      .filter((entry) => changedPackages.has(normalizePackage(entry.pkg)));
    if (selected.length === 0) return skipped("No fuzz case targets a changed package");
    for (const entry of selected) {
      const result = await this.#run(
        "go",
        ["test", "-run=^$", `-fuzz=^${entry.target}$`, `-fuzztime=${entry.duration}`, entry.pkg],
        30 * minute,
      );
      if (result.exitCode !== 0) return failed(`Fuzz case ${entry.target} failed in ${entry.pkg}`, processDetails(result));
    }
    return passed(`${selected.length} fuzz case(s) passed`);
  }

  public async mutation(): Promise<CheckOutcome> {
    const scope = this.#input("packages", ["./..."]);
    const changed = new Set(this.#changedGoFiles().filter(isProductionGoFile).map(packageDirectory));
    if (!changed.size) return skipped("No production Go file changed");
    const present: string[] = [];
    for (const pattern of scope) {
      const directories = goScopeDirectories(pattern, this.#request).map(directory => existsSync(join(this.#dir, directory)));
      if (!directories.length || directories[0]) present.push(pattern);
      else if (this.#request.sharedConfiguration === undefined && !directories.includes(true)) return unavailable(goScopeMissing(pattern));
    }
    if (present.length === 0) return skipped(goScopeElsewhere(scope));
    const packages = (await this.#listPackages(present)).filter(dir => changed.has(dir));
    if (packages.length === 0) return skipped("No production package in the mutation scope changed");
    const tool = await this.#tool("gremlins");
    if (tool.status !== "ready") return tool.outcome;
    const modulePath = await this.#modulePath();
    const config = existsSync(join(this.#dir, ".gremlins.yaml")) ? ["--config", ".gremlins.yaml"] : [];
    const selected = await this.#run("go", gremlinsVersion(tool.modfile), minute, { GOWORK: "off" });
    if (selected.exitCode !== 0) return unavailable("Could not resolve the pinned Gremlins version", processDetails(selected));
    const version = completeStdout(selected, "The Gremlins version").trim();
    if (oldGremlins.test(version)) return unavailable(gremlinsTooOld);
    // Project thresholds judge whole packages. Only Railguard judges changed lines.
    const { base } = this.#request.changes;
    // Gremlins compares with a merge base, which Git refuses to choose when there are several.
    const ancestor = base === null ? "" : (await this.#run("git", ["merge-base", "HEAD", base], minute)).stdout?.trim();
    const diff = base === null ? [] : ["--diff", ancestor || base, "--threshold-efficacy", "0", "--threshold-mcover", "0"];
    const scratch = await mkdtemp(join(tmpdir(), "railguard-mutation-"));
    const cache = { GOCACHE: join(scratch, "go-build") };
    const survivors: string[] = [];
    const skippedOnChange: string[] = [];
    let killed = 0;
    try {
      for (const [index, dir] of packages.sort().entries()) {
        const report = join(scratch, `report-${index}.json`);
        const result = await this.#run(
          "go",
          [...tool.prefix, "gremlins", ...config, "unleash", ...diff, "--silent", "-o", report, packagePattern(dir)],
          60 * minute,
          cache,
        );
        if (result.exitCode !== 0) return failed(`Gremlins failed for ${packagePattern(dir)}`, processDetails(result));
        const invalid = () => failed(`Unreadable Gremlins report for ${packagePattern(dir)}`, processDetails(result));
        let parsed: GremlinsReport;
        try {
          parsed = JSON.parse(await readFile(report, "utf8")) as GremlinsReport;
        } catch {
          return invalid();
        }
        if (!Array.isArray(parsed?.files)) return invalid();
        for (const file of parsed.files) {
          if (typeof file?.file_name !== "string" || !file.file_name || !Array.isArray(file.mutations)) return invalid();
          const path = mutationFile(file.file_name, dir, modulePath, this.#dir);
          for (const mutation of file.mutations) {
            if (!Number.isSafeInteger(mutation?.line) || mutation.line < 1 ||
                !Number.isSafeInteger(mutation.column) || mutation.column < 1 ||
                typeof mutation.type !== "string" || !mutation.type || !gremlinsStatuses.has(mutation.status)) return invalid();
            if (!isLineChanged(this.#changed.get(path), mutation.line)) continue;
            if (["RUNNABLE", "ERRORED", "FLAKY"].includes(mutation.status)) {
              return failed("Gremlins did not reach a stable verdict", [`${path}:${mutation.line} ${mutation.status}`]);
            }
            if (mutation.status === "KILLED") killed += 1;
            const label = `${posix.join(this.#request.unitRoot, path)}:${mutation.line}:${mutation.column} ${mutation.type} ${mutation.status}`;
            if (mutation.status === "SKIPPED") skippedOnChange.push(label);
            if (mutation.status === "LIVED" || mutation.status === "NOT COVERED") survivors.push(label);
          }
        }
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    if (skippedOnChange.length > 0) {
      return failed(`Gremlins skipped ${skippedOnChange.length} mutant(s) on changed lines; its --diff missed them`, skippedOnChange);
    }
    return survivors.length === 0
      ? passed(`${killed} mutant(s) killed on changed lines`)
      : failed(`${survivors.length} mutant(s) survived on changed lines`, survivors);
  }

  public async e2e(): Promise<CheckOutcome> {
    const packages = this.#input("packages", ["disabled"]).filter((value) => value !== "disabled");
    if (packages.length === 0) return skipped("No end-to-end package configured");
    if (this.#changed.size === 0 && !this.#deleted.length && !this.#request.inheritedChange) return skipped("Module unchanged");
    const result = await runShell(this.#process, `${goE2eRunner}\nrailguard_go_e2e "$@"`, this.#options(60 * minute), packages);
    const [summary, ...details] = lines(completeStdout(result, "The Go end-to-end verdict"));
    if (!summary) return unavailable("Could not run the Go end-to-end suite", processDetails(result));
    if (result.exitCode === 0) return passed(summary, details);
    if (result.exitCode === 4) return unavailable(summary, details.length ? details : lines(result.stderr).slice(-60));
    return failed(summary, [...details, ...lines(result.stderr).slice(-60)]);
  }

  public async imports(): Promise<CheckOutcome> {
    const scratch = await mkdtemp(join(tmpdir(), "railguard-imports-"));
    try {
      const listing = join(scratch, "files");
      const check = goImportsCheck(this.#request.inputs, { files: listing, root: this.#request.unitRoot });
      if (check.kind === "skipped") return skipped(check.reason);
      const files = this.#changedGoFiles().filter(file => isProductionGoFile(file) && existsSync(join(this.#dir, file)));
      await writeFile(listing, JSON.stringify(files));
      const result = await runShell(this.#process, [...check.helpers ?? [], check.body].join("\n"), this.#options(5 * minute));
      const [summary, ...details] = lines(completeStdout(result, "The Go import verdict"));
      if (!summary) return unavailable("Could not check Go imports", processDetails(result));
      if (result.exitCode !== 0) return failed(summary, details);
      return files.length === 0 ? skipped([summary, ...details].join("; ")) : passed(summary, details);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Functions that no program of `dead_code_roots` reaches, by golang.org/x/tools' deadcode, in the
   * changed production files. Code reached only from tests is dead: tests are not programs.
   */
  public async deadCode(): Promise<CheckOutcome> {
    const roots = this.#input("dead_code_roots", ["./..."]).filter((value) => value !== "disabled");
    if (roots.length === 0) return skipped("Dead code detection is disabled");
    const files = new Set(this.#changedGoFiles().filter(isProductionGoFile));
    if (files.size === 0) return skipped("No production Go file changed");
    const result = await this.#run("go", ["run", deadcodeModule, ...roots], 15 * minute);
    if (result.exitCode !== 0) {
      return /no main packages/u.test(result.stderr)
        ? skipped(noProgram)
        : unavailable("deadcode could not analyze the module", processDetails(result));
    }
    const found = lines(completeStdout(result, "The deadcode report")).filter((line) => files.has(line.slice(0, line.indexOf(":"))));
    return found.length === 0
      ? passed(`No unreachable function in ${files.size} changed file(s)`)
      : failed(`${found.length} unreachable function(s) in changed files`, [
          ...found.map((line) => posix.join(this.#request.unitRoot, line)),
          "Delete the code, call it from a program, or, if a test is its only user, move it into the test.",
        ]);
  }

  /** Go looks for a workspace in the module directory and its ancestors. */
  #workspaceChanged(): boolean {
    const { changes, unitRoot } = this.#request;
    for (let root = unitRoot; ; root = posix.dirname(root)) {
      for (const name of ["go.work", "go.work.sum"]) {
        const path = posix.join(root, name);
        if (changes.files.has(path) || changes.deleted.includes(path)) return true;
      }
      if (root === ".") return false;
    }
  }

  /** A removed package or changed dependency can break any consumer in this module. */
  #packagePatterns(): string[] {
    const module = this.#dependenciesChanged() || this.#workspaceChanged() ||
      this.#deleted.some(file => file.endsWith(".go") && !ignoredByGo(file));
    return module ? ["./..."] : [...new Set(this.#changedGoFiles().map(packageDirectory))].map(packagePattern);
  }

  async #listPackages(patterns: readonly string[], tags = ""): Promise<string[]> {
    if (!patterns.length) return [];
    // -e keeps directories excluded by build tags in the listing. An unresolved
    // package has no directory. Keep Go's diagnostic and fail instead of skipping it.
    const format = "{{if and .Dir .Module}}{{if or .GoFiles .CgoFiles .TestGoFiles .XTestGoFiles}}{{.Module.Path}}\t{{.ImportPath}}{{end}}{{else}}{{.Error}}{{end}}";
    const result = await this.#run("go", [
      "list", "-e", "-find", ...(tags ? [`-tags=${tags}`] : []), "-f", format, ...patterns,
    ], 5 * minute);
    if (result.exitCode !== 0) throw new Error("go list failed. " + processDetails(result).join("\n"));
    return lines(completeStdout(result, "The Go package list")).map(line => {
      const [modulePath, pkg] = line.split("\t");
      const dir = pkg && modulePath ? moduleDirectory(pkg, modulePath) : null;
      if (dir === null) throw new Error("go list failed. " + line);
      return dir;
    });
  }

  async #tool(name: string): Promise<
    | { readonly status: "ready"; readonly prefix: readonly string[]; readonly modfile: string }
    | { readonly status: "unavailable"; readonly outcome: CheckOutcome }
  > {
    const modfile = this.#input("tool_modfile", ["go.mod"])[0] ?? "go.mod";
    const shared = this.#request.sharedConfiguration;
    for (const candidate of [modfile, ...(shared === undefined ? [] : [sharedToolModfile(shared)])]) {
      const prefix = ["tool", `-modfile=${candidate}`];
      const probe = await this.#run("go", [...prefix, "-n", name], minute);
      if (probe.exitCode === 0) return { status: "ready", prefix, modfile: candidate };
    }
    return {
      status: "unavailable",
      outcome: unavailable(`${name} is not a tool of ${modfile}`, [
        `Pin it with: go get -tool -modfile=${modfile} <module>@<version>`,
        ...(shared === undefined ? [] : [`Or for every repository, from ${shared}: go get -tool <module>@<version>`]),
      ]),
    };
  }

  async #isGenerated(file: string): Promise<boolean> {
    try {
      return isGeneratedGoSource(await readFile(join(this.#dir, file), "utf8"));
    } catch {
      // A deleted file has no header to read and no lines left to measure.
      return false;
    }
  }

  async #modulePath(): Promise<string | null> {
    const result = await this.#run("go", ["list", "-m"], minute, { GOWORK: "off" });
    if (result.exitCode !== 0) throw new Error("go list failed. " + processDetails(result).join("\n"));
    return completeStdout(result, "The Go module path").trim() || null;
  }

  #changedGoFiles(): string[] {
    return [...this.#changed.keys()].filter((file) => file.endsWith(".go") && !ignoredByGo(file)).sort();
  }

  #dependenciesChanged(): boolean {
    return this.#changed.has("go.mod") || this.#changed.has("go.sum") || this.#deleted.includes("go.sum");
  }

  #input(id: string, fallback: readonly string[]): readonly string[] {
    return this.#request.inputs[id] ?? fallback;
  }

  async #run(
    command: string,
    args: readonly string[],
    timeoutMs: number,
    env?: Readonly<Record<string, string>>,
  ): Promise<ProcessResult> {
    return this.#process.run(command, args, this.#options(timeoutMs, env));
  }

  #options(timeoutMs: number, env?: Readonly<Record<string, string>>): ProcessOptions {
    return {
      cwd: this.#dir,
      timeoutMs,
      ...(env === undefined ? {} : { env }),
      ...(this.#request.signal === undefined ? {} : { signal: this.#request.signal }),
    };
  }
}

interface Mutant {
  readonly line: number;
  readonly column: number;
  readonly type: string;
  readonly status: string;
}

const gremlinsStatuses = new Set([
  "KILLED", "TIMED OUT", "NOT VIABLE", "SKIPPED", "ERRORED", "RUN TIMED OUT", "FLAKY", "RUNNABLE", "LIVED", "NOT COVERED",
]);

interface GremlinsReport {
  readonly files: readonly {
    readonly file_name: string;
    readonly mutations: readonly Mutant[];
  }[];
}

function normalizePackage(pattern: string): string {
  const value = pattern.replace(/^\.\//, "").replace(/\/$/, "");
  return value.length === 0 || value === "." ? "." : value;
}

function packageDirectory(file: string): string {
  return posix.dirname(file);
}

function packagePattern(dir: string): string {
  return dir === "." ? "." : `./${dir}`;
}

/** Go import paths are stable across symlinks, Windows junctions and native path separators. */
function moduleDirectory(pkg: string, modulePath: string): string | null {
  if (pkg === modulePath) return ".";
  return pkg.startsWith(`${modulePath}/`) ? pkg.slice(modulePath.length + 1) : null;
}

function mutationFile(fileName: string, dir: string, modulePath: string | null, unitDir: string): string {
  if (fileName.startsWith(`${unitDir}/`)) return fileName.slice(unitDir.length + 1);
  if (modulePath !== null && fileName.startsWith(`${modulePath}/`)) return fileName.slice(modulePath.length + 1);
  return fileName.includes("/") ? fileName : posix.join(dir, fileName);
}

/** Files the Go tool ignores for `./...`: vendored, testdata, or under a `.` or `_` directory. */
function ignoredByGo(file: string): boolean {
  return file.split("/").slice(0, -1).some(
    (segment) => segment === "vendor" || segment === "testdata" || segment.startsWith(".") || segment.startsWith("_"),
  );
}

function isProductionGoFile(file: string): boolean {
  return file.endsWith(".go") && !file.endsWith("_test.go") && !ignoredByGo(file);
}

function describePackages(packages: readonly string[]): string {
  return packages.length <= 3 ? packages.join(" ") : `${packages.length} packages`;
}

function chunks<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

function lines(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}

function passed(summary: string, details: readonly string[] = []): CheckOutcome {
  return { status: "passed", summary, details };
}

function failed(summary: string, details: readonly string[] = []): CheckOutcome {
  return { status: "failed", summary, details };
}

function skipped(summary: string): CheckOutcome {
  return { status: "skipped", summary, details: [] };
}

function unavailable(summary: string, details: readonly string[] = []): CheckOutcome {
  return { status: "unavailable", summary, details };
}
