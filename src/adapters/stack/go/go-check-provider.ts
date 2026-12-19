import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import {
  changedFilesInUnit,
  isLineChanged,
  type ChangedLines,
  type CheckOutcome,
  type CheckProvider,
  type CheckRequest,
  type FullCheck,
  type FullCheckRequest,
  type ProcessResult,
  type ProcessRunner,
} from "../../../domain/verification/checks.js";
import {
  belowThreshold,
  changedLineCoverage,
  coveragePercent,
  lineRanges,
} from "../../../domain/verification/coverage.js";
import { endToEndOutcome, type TestCase, type TestRun } from "../../../domain/verification/test-run.js";
import { railguardCacheRoot } from "../../platform/tools/pinned-tool.js";
import caseHeadersSource from "./case-headers.go";
import { coverProfileLines, isGeneratedGoSource, parseCoverProfile } from "./go-coverage.js";
import { deadcodeModule, goFullCheck, gremlinsOverrides, noCore, noProgram } from "./go-full-checks.js";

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

class GoUnit {
  readonly #request: CheckRequest;
  readonly #process: ProcessRunner;
  readonly #dir: string;
  readonly #changed: ReadonlyMap<string, ChangedLines>;

  public constructor(request: CheckRequest, process: ProcessRunner) {
    this.#request = request;
    this.#process = process;
    this.#dir = request.unitRoot === "." ? request.repositoryRoot : join(request.repositoryRoot, request.unitRoot);
    this.#changed = changedFilesInUnit(request.changes, request.unitRoot);
  }

  public async format(): Promise<CheckOutcome> {
    const files = this.#changedGoFiles();
    if (files.length === 0) return skipped("No Go file changed");
    const unformatted: string[] = [];
    for (const batch of chunks(files, 200)) {
      const result = await this.#run("gofmt", ["-l", ...batch], 5 * minute);
      if (result.exitCode !== 0) return failed("gofmt could not read the sources", output(result));
      unformatted.push(...lines(result.stdout).filter((file) => !ignoredByGo(file)));
    }
    return unformatted.length === 0
      ? passed(`${files.length} Go file(s) formatted`)
      : failed(`${unformatted.length} Go file(s) need gofmt`, unformatted.map((file) => `gofmt -w ${file}`));
  }

  /**
   * Vets the changed packages, and again with each of `build_tags` the packages whose changed
   * files name one of its tags in a `//go:build` line, such as an end-to-end suite behind `e2e`.
   * Vet type-checks the test files too, so a suite that no longer compiles fails here.
   */
  public async vet(): Promise<CheckOutcome> {
    const runs = [{ tags: null as string | null, packages: await this.#packages() }];
    for (const tags of this.#input("build_tags", []).filter((value) => value !== "none")) {
      const files = await this.#filesNamingTags(tags.split(","));
      if (files.length === 0) continue;
      const listed = await this.#listPackages([...new Set(files.map(packageDirectory))].map(packagePattern), tags);
      runs.push({ tags, packages: listed.filter((entry) => entry.files > 0).map((entry) => packagePattern(entry.dir)) });
    }
    const vetted = runs.filter((run) => run.packages.length > 0);
    if (vetted.length === 0) return skipped("No Go package changed");
    const describe = (run: (typeof vetted)[number]) =>
      `${describePackages(run.packages)}${run.tags === null ? "" : ` with -tags=${run.tags}`}`;
    for (const run of vetted) {
      const result = await this.#run("go", ["vet", ...(run.tags === null ? [] : [`-tags=${run.tags}`]), ...run.packages], 10 * minute);
      if (result.exitCode !== 0) return failed(`go vet reported problems in ${describe(run)}`, output(result));
    }
    return passed(`go vet passed for ${vetted.map(describe).join("; ")}`);
  }

  public async test(race: boolean): Promise<CheckOutcome> {
    const packages = await this.#packages();
    if (packages.length === 0) return skipped("No Go package changed");
    const flags = race ? ["-race", "-shuffle=on"] : [];
    const result = await this.#run("go", ["test", "-count=1", ...flags, ...packages], 30 * minute);
    const label = race ? "Race-enabled tests" : "Tests";
    return result.exitCode === 0
      ? passed(`${label} passed for ${describePackages(packages)}`)
      : failed(`${label} failed for ${describePackages(packages)}`, output(result));
  }

  public async modVerify(): Promise<CheckOutcome> {
    if (!this.#dependenciesChanged()) return skipped("go.mod and go.sum unchanged");
    const result = await this.#run("go", ["mod", "verify"], 10 * minute);
    return result.exitCode === 0 ? passed("Module checksums verified") : failed("go mod verify failed", output(result));
  }

  public async lint(): Promise<CheckOutcome> {
    if (this.#changedGoFiles().length === 0) return skipped("No Go file changed");
    const config = golangciConfigs.find((name) => existsSync(join(this.#dir, name)));
    if (config === undefined) {
      return unavailable(
        "No golangci-lint configuration in the module root",
        ["Create .golangci.yml (the configure-go-quality skill provides the default)."],
      );
    }
    const tool = await this.#tool("golangci-lint");
    if (tool.status !== "ready") return tool.outcome;
    const base = this.#request.changes.base;
    const newOnly = base === null ? [] : [`--new-from-rev=${base}`];
    const result = await this.#run("go", [...tool.prefix, "golangci-lint", "run", "--config", config, ...newOnly, "./..."], 15 * minute);
    if (result.exitCode === 0) {
      return passed(newOnly.length === 0 ? "golangci-lint found no issue" : "golangci-lint found no new issue");
    }
    return failed(
      newOnly.length === 0 ? "golangci-lint reported issues" : "golangci-lint reported issues introduced by this change",
      output(result),
    );
  }

  public async coverage(): Promise<CheckOutcome> {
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
      const affected = await this.#affectedTestPackages(testPackages, [...changedSources.keys()], modulePath);
      const result = await this.#run("go", [
        "test", "-count=1", "-covermode=set", `-coverpkg=${coverPackages.join(",")}`,
        `-coverprofile=${profilePath}`, ...affected,
      ], 30 * minute);
      let profile: string;
      try {
        profile = await readFile(profilePath, "utf8");
      } catch {
        return failed("Tests did not produce a coverage profile", output(result));
      }
      const tagged = await this.#taggedCoverage(profile, modulePath, changedSources, coverPackages, testPackages, scratch);
      profile = tagged.profile;
      const blocks = parseCoverProfile(profile, modulePath);
      const corePatterns = this.#input("core_packages", []);
      const isCore = (file: string) => corePatterns.some((pattern) => matchesPackagePattern(posix.dirname(file), pattern));
      const coreMin = numberParam(this.#request.params.core_min, 100);
      const warnings = [
        ...(result.exitCode === 0 ? [] : ["Some tests failed; coverage only counts the tests that ran."]),
        ...tagged.warnings,
      ];
      // A changed file without blocks has no statements, unless its package never ran: a build or
      // test failure leaves the package out of the profile, which must not read as covered.
      const measured = new Set(blocks.map((block) => posix.dirname(block.file)));
      const inCoverPackages = (file: string) =>
        coverPackages.some((pattern) => matchesPackagePattern(posix.dirname(file), pattern));
      const changedFiles = [...changedSources.keys()].sort();
      const unitPath = (file: string) => posix.join(this.#request.unitRoot, file);
      const unmeasured = result.exitCode === 0
        ? []
        : changedFiles.filter((file) => inCoverPackages(file) && !measured.has(posix.dirname(file)));
      if (unmeasured.length > 0) {
        return failed("Coverage of changed files could not be measured", [
          ...unmeasured.map((file) => `${unitPath(file)}: its package did not build or its tests did not run`),
          ...output(result),
        ]);
      }
      const outside = changedFiles
        .filter((file) => !inCoverPackages(file))
        .map((file) => `${unitPath(file)}: not measured, outside core_cover_packages and overall_cover_packages`);
      const changedMin = numberParam(this.#request.params.changed_min, 80);
      const lines = coverProfileLines(blocks);
      const core = changedLineCoverage(lines, changedSources, isCore);
      const other = changedLineCoverage(lines, changedSources, (file) => !isCore(file));
      const problems = [
        ...belowThreshold("changed core lines", core, coreMin),
        ...belowThreshold("changed lines", other, changedMin),
      ];
      const uncovered = [...core.uncovered, ...other.uncovered]
        .map(([file, missing]) => `${unitPath(file)}: uncovered lines ${lineRanges(missing)}`);
      const summary = `Changed-line coverage: core ${coveragePercent(core)}, other ${coveragePercent(other)}` +
        (outside.length === 0 ? "" : `; ${outside.length} changed file(s) not measured`) +
        (generated.size === 0 ? "" : `; ${generated.size} generated file(s) skipped`);
      const ran = tagged.ran.length === 0 ? "" : `; with ${tagged.ran.map((tags) => `-tags=${tags}`).join(", ")}`;
      return problems.length === 0
        ? passed(summary + ran, [...outside, ...generatedDetails, ...warnings])
        : failed(summary + ran, [...problems, ...uncovered, ...outside, ...generatedDetails, ...warnings, ...tagged.failures]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Suites behind a build tag (`build_tags`), such as an adapter's tests that need a database, cover
   * lines no untagged test reaches. When the untagged run leaves a changed line uncovered, or a
   * changed file names the tag (it builds only with it), each tag set runs the packages whose test
   * files name it, and their profile joins the untagged one. No other check runs a tagged suite, so
   * one that fails, for example because its environment is missing, counts nothing: it warns and
   * shows its output, and the lines only it would reach stay uncovered.
   */
  async #taggedCoverage(
    profile: string,
    modulePath: string,
    changed: ReadonlyMap<string, ChangedLines>,
    coverPackages: readonly string[],
    testPackages: readonly string[],
    scratch: string,
  ): Promise<{ profile: string; ran: string[]; warnings: string[]; failures: string[] }> {
    const outcome = { profile, ran: [] as string[], warnings: [] as string[], failures: [] as string[] };
    for (const tags of this.#input("build_tags", []).filter((value) => value !== "none")) {
      const all = changedLineCoverage(coverProfileLines(parseCoverProfile(outcome.profile, modulePath)), changed, () => true);
      if (all.covered === all.total && !(await this.#changedFilesNameTags([...changed.keys()], tags.split(",")))) continue;
      const packages = await this.#packagesWithTaggedTests(testPackages, tags);
      if (packages.length === 0) continue;
      const path = join(scratch, `coverage-${outcome.ran.length}.out`);
      const result = await this.#run("go", [
        "test", "-count=1", "-covermode=set", `-tags=${tags}`, `-coverpkg=${coverPackages.join(",")}`,
        `-coverprofile=${path}`, ...packages,
      ], 30 * minute);
      outcome.ran.push(tags);
      if (result.exitCode === 0) {
        outcome.profile += `\n${await readFile(path, "utf8").catch(() => "")}`;
      } else {
        outcome.warnings.push(`Tests with -tags=${tags} failed or could not start; their coverage counts nothing.`);
        outcome.failures.push(...output(result));
      }
    }
    return outcome;
  }

  async #changedFilesNameTags(files: readonly string[], tags: readonly string[]): Promise<boolean> {
    for (const file of files) {
      if (namesTags(await readFile(join(this.#dir, file), "utf8").catch(() => ""), tags)) return true;
    }
    return false;
  }

  /**
   * The packages among `patterns` whose tests can reach a changed file: the changed packages and
   * those whose test binary links one. Only those can cover a changed line, so the rest need not
   * run. Tagged suites keep every package, since their imports are invisible without the tag.
   * When Go cannot list them, every package in `patterns` runs.
   */
  async #affectedTestPackages(patterns: readonly string[], changedFiles: readonly string[], modulePath: string): Promise<readonly string[]> {
    const changed = new Set(changedFiles.map((file) => {
      const dir = posix.dirname(file);
      return dir === "." ? modulePath : `${modulePath}/${dir}`;
    }));
    // Only a test binary's dependencies matter; listing every package's would multiply the output.
    const result = await this.#run(
      "go",
      ["list", "-e", "-test", "-f", "{{.ImportPath}}{{if and (not .ForTest) (eq .Name \"main\")}}\t{{join .Deps \",\"}}{{end}}", ...patterns],
      5 * minute,
    );
    // A listing cut short could leave a changed package's own tests out: run them all instead.
    if (result.exitCode !== 0 || /earlier bytes of output were left out/u.test(result.stderr)) return patterns;
    const affected = new Set<string>();
    for (const line of lines(result.stdout)) {
      const [importPath = "", deps = ""] = line.split("\t");
      // `-test` lists each package, its test variants (`p [p.test]`) and its test binary (`p.test`).
      if (changed.has(importPath)) affected.add(importPath);
      if (!importPath.endsWith(".test") || importPath.includes(" ")) continue;
      const linked = deps.split(",").map((dep) => dep.replace(/ \[.*$/u, ""));
      if (linked.some((dep) => changed.has(dep))) affected.add(importPath.slice(0, -".test".length));
    }
    return affected.size === 0 ? patterns : [...affected].sort();
  }

  /** Packages among `patterns` with a test file whose `//go:build` line names one of `tags`. */
  async #packagesWithTaggedTests(patterns: readonly string[], tags: string): Promise<string[]> {
    const result = await this.#run(
      "go",
      ["list", "-e", `-tags=${tags}`, "-f", "{{.Dir}}\t{{join .TestGoFiles \",\"}},{{join .XTestGoFiles \",\"}}", ...patterns],
      5 * minute,
    );
    const packages: string[] = [];
    for (const line of lines(result.stdout)) {
      const [dir, files = ""] = line.split("\t");
      if (dir === undefined || !dir.startsWith(this.#dir)) continue;
      for (const file of files.split(",").filter((name) => name.length > 0)) {
        const source = await readFile(join(dir, file), "utf8").catch(() => "");
        if (namesTags(source, tags.split(","))) {
          packages.push(packagePattern(dir === this.#dir ? "." : dir.slice(this.#dir.length + 1).split("\\").join("/")));
          break;
        }
      }
    }
    return packages;
  }

  public async vulnerabilities(): Promise<CheckOutcome> {
    if (!this.#dependenciesChanged()) return skipped("go.mod and go.sum unchanged");
    const tool = await this.#tool("govulncheck");
    if (tool.status !== "ready") return tool.outcome;
    const result = await this.#run("go", [...tool.prefix, "govulncheck", "./..."], 15 * minute);
    return result.exitCode === 0
      ? passed("No reachable known vulnerability")
      : failed("govulncheck reported reachable vulnerabilities", output(result));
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
      if (result.exitCode !== 0) return failed(`Fuzz case ${entry.target} failed in ${entry.pkg}`, output(result));
    }
    return passed(`${selected.length} fuzz case(s) passed`);
  }

  public async mutation(): Promise<CheckOutcome> {
    const scope = this.#input("packages", ["./..."]);
    const packages = [...new Set(this.#changedGoFiles().filter(isProductionGoFile).map(packageDirectory))]
      .filter((dir) => scope.some((pattern) => matchesPackagePattern(dir, pattern)));
    if (packages.length === 0) return skipped("No production package in the mutation scope changed");
    const tool = await this.#tool("gremlins");
    if (tool.status !== "ready") return tool.outcome;
    const modulePath = await this.#modulePath();
    const config = existsSync(join(this.#dir, ".gremlins.yaml")) ? ["--config", ".gremlins.yaml"] : [];
    const diff = await this.#gremlinsDiff();
    const scratch = await mkdtemp(join(tmpdir(), "railguard-mutation-"));
    const mutationCache = await claimMutationCache(scratch);
    const cache = { GOCACHE: mutationCache.dir };
    const survivors: string[] = [];
    const limitations: string[] = [];
    const skippedOnChange: string[] = [];
    let killed = 0;
    try {
      await this.#run("go", [...tool.prefix, "-n", "gremlins"], 10 * minute, cache);
      for (const [index, dir] of packages.sort().entries()) {
        const report = join(scratch, `report-${index}.json`);
        // What the package's tests build is reused by every mutant: build it first, so only the
        // mutants' builds are new afterwards and are removed once the package is judged.
        await this.#run("go", ["test", "-c", "-cover", "-o", `${scratch}/`, packagePattern(dir)], 30 * minute, cache);
        const kept = await cacheFiles(cache.GOCACHE);
        const result = await this.#run(
          "go",
          [...tool.prefix, "gremlins", ...config, "unleash", ...gremlinsOverrides, ...diff, "--silent", "-o", report, packagePattern(dir)],
          60 * minute,
          cache,
        );
        // A run that lost the cache to another leaves its builds for Go to trim: removing what is
        // new would remove what the other run is building.
        if (await mutationCache.owns()) await removeAddedFiles(cache.GOCACHE, kept);
        if (result.exitCode !== 0) return failed(`Gremlins failed for ${packagePattern(dir)}`, output(result));
        let parsed: GremlinsReport;
        try {
          parsed = JSON.parse(await readFile(report, "utf8")) as GremlinsReport;
        } catch {
          // Gremlins succeeds without a report when the package has no statement to mutate.
          continue;
        }
        const unjudged: MutantAt[] = [];
        for (const file of parsed.files ?? []) {
          const path = mutationFile(file.file_name, dir, modulePath, this.#dir);
          for (const mutation of file.mutations ?? []) {
            if (!isLineChanged(this.#changed.get(path), mutation.line)) continue;
            if (mutation.status === "KILLED" || mutation.status === "TIMED OUT") killed += 1;
            if (mutation.status === "SKIPPED") {
              skippedOnChange.push(`${posix.join(this.#request.unitRoot, path)}:${mutation.line}:${mutation.column} ${mutation.type} SKIPPED`);
            }
            if (mutation.status === "LIVED" || mutation.status === "NOT COVERED") unjudged.push({ path, ...mutation });
          }
        }
        const caseHeaders = await this.#caseHeaderMutants(dir, unjudged.filter((mutant) => mutant.status === "NOT COVERED"), modulePath, scratch, index);
        for (const mutant of unjudged) {
          const label = `${posix.join(this.#request.unitRoot, mutant.path)}:${mutant.line}:${mutant.column} ${mutant.type} ${mutant.status}`;
          if (caseHeaders.has(mutant)) limitations.push(`${label}: engine limitation, a case header has no coverage block; its clause ran`);
          else survivors.push(label);
        }
      }
    } finally {
      await mutationCache.release();
      await rm(scratch, { recursive: true, force: true });
    }
    if (skippedOnChange.length > 0) {
      return failed(`Gremlins skipped ${skippedOnChange.length} mutant(s) on changed lines; its --diff missed them`, skippedOnChange);
    }
    const unjudgedNote = limitations.length === 0 ? "" : `; ${limitations.length} on case headers left to the engine's limitation`;
    return survivors.length === 0
      ? passed(`${killed} mutant(s) killed on changed lines${unjudgedNote}`, limitations)
      : failed(`${survivors.length} mutant(s) survived on changed lines${unjudgedNote}`, [...survivors, ...limitations]);
  }

  /**
   * NOT COVERED mutants that Gremlins can never cover: Go's coverage profile gives a switch or
   * select case header no block, so its mutants read as NOT COVERED whatever the tests do. Such a
   * mutant is an engine limitation when the go/ast parser places it in a case header and the
   * clause's body ran in the package's tests: a block that starts between the header's colon and
   * the clause's end has a count. Go up to 1.26 starts that block right after the colon; Go 1.27
   * starts it at the first statement. Anything else stays NOT COVERED.
   */
  async #caseHeaderMutants(
    dir: string,
    candidates: readonly MutantAt[],
    modulePath: string | null,
    scratch: string,
    index: number,
  ): Promise<ReadonlySet<MutantAt>> {
    const found = new Set<MutantAt>();
    if (candidates.length === 0 || modulePath === null) return found;
    const profilePath = join(scratch, `cover-${index}.out`);
    await this.#run("go", ["test", "-count=1", "-covermode=set", `-coverprofile=${profilePath}`, packagePattern(dir)], 30 * minute);
    let profile: string;
    try {
      profile = await readFile(profilePath, "utf8");
    } catch {
      return found;
    }
    const ran = parseCoverProfile(profile, modulePath).filter((block) => block.count > 0);
    const helper = join(scratch, "case-headers", process.platform === "win32" ? "case-headers.exe" : "case-headers");
    if (!existsSync(helper)) {
      await mkdir(dirname(helper), { recursive: true });
      await writeFile(join(dirname(helper), "main.go"), caseHeadersSource);
      const built = await this.#process.run("go", ["build", "-o", helper, "main.go"], { cwd: dirname(helper), timeoutMs: 5 * minute });
      if (built.exitCode !== 0) return found;
    }
    for (const [path, mutants] of groupBy(candidates, (mutant) => mutant.path)) {
      const positions = [...new Set(mutants.map((mutant) => `${mutant.line}:${mutant.column}`))];
      const result = await this.#process.run(helper, [join(this.#dir, path), ...positions], { cwd: this.#dir, timeoutMs: minute });
      if (result.exitCode !== 0) continue;
      const spans = new Map(lines(result.stdout).map((line) => {
        const [position = "", colon = "-", end = "-"] = line.split(" ");
        return [position, colon === "-" ? null : { colon: linePosition(colon), end: linePosition(end) }] as const;
      }));
      for (const mutant of mutants) {
        const span = spans.get(`${mutant.line}:${mutant.column}`);
        if (span === undefined || span === null) continue;
        const inBody = (block: (typeof ran)[number]) =>
          block.file === path &&
          comparePositions({ line: block.startLine, column: block.startColumn }, span.colon) >= 0 &&
          comparePositions({ line: block.startLine, column: block.startColumn }, span.end) <= 0;
        if (ran.some(inBody)) found.add(mutant);
      }
    }
    return found;
  }

  public async e2e(): Promise<CheckOutcome> {
    const packages = this.#input("packages", ["disabled"]).filter((value) => value !== "disabled");
    if (packages.length === 0) return skipped("No end-to-end package configured");
    if (this.#changed.size === 0) return skipped("Module unchanged");
    // Only tests in files that build with the e2e tag, in the packages that hold them, are the suite:
    // an untagged unit test beside them, or of the same name in another package, would otherwise
    // pass for it.
    const suite = await this.#endToEndTests(packages);
    if (suite === null) return unavailable("go list could not resolve the end-to-end packages");
    if (suite.size === 0) {
      return failed(`No end-to-end test ran in ${describePackages(packages)}`, [
        "No test file in these packages builds with the e2e tag. Add the suite, or set packages to disabled.",
      ]);
    }
    // Each package runs the tests its own tagged files declare.
    let result: ProcessResult | undefined;
    let stdout = "";
    for (const [path, names] of suite) {
      const ran = await this.#run("go", ["test", "-json", "-count=1", "-tags=e2e", "-timeout=5m", `-run=^(?:${names.join("|")})$`, path], 10 * minute);
      stdout += `${ran.stdout}\n`;
      if (result === undefined || result.exitCode === 0) result = ran;
    }
    const run = endToEndRun(stdout);
    return endToEndOutcome({
      succeeded: result!.exitCode === 0,
      run,
      where: describePackages(packages),
      hints: {
        noTest: "No test file in these packages builds with the e2e tag. Add the suite, or set packages to disabled.",
        silent: "The suite started and ran no test: its TestMain may have skipped it, for example for a missing environment.",
      },
      output: run.output.length > 0 ? run.output : output(result!),
    });
  }

  /** Top-level tests declared in test files whose //go:build line names e2e, by package. */
  async #endToEndTests(packages: readonly string[]): Promise<ReadonlyMap<string, string[]> | null> {
    const listed = await this.#run("go", ["list", "-tags=e2e", "-f", "{{.ImportPath}}|{{.Dir}}", ...packages], 5 * minute);
    if (listed.exitCode !== 0) return null;
    const suite = new Map<string, Set<string>>();
    for (const line of lines(listed.stdout)) {
      const split = line.indexOf("|");
      const [path, dir] = [line.slice(0, split), line.slice(split + 1)];
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        if (!name.endsWith("_test.go")) continue;
        const source = await readFile(join(dir, name), "utf8").catch(() => "");
        if (!/^\/\/go:build\b.*(?<![\w.])e2e(?![\w.])/mu.test(source)) continue;
        for (const match of source.matchAll(/^func[ \t]+(Test\w*)[ \t]*\(/gmu)) {
          if (match[1] !== "TestMain") suite.set(path, (suite.get(path) ?? new Set()).add(match[1]!));
        }
      }
    }
    return new Map([...suite].sort(([left], [right]) => left.localeCompare(right)).map(([path, names]) => [path, [...names].sort()]));
  }

  /**
   * Dependency direction: files in core packages may import only the standard library (minus
   * transport and persistence packages), other core packages and explicitly allowed modules;
   * `forbidden_imports` adds `from -> to` package rules
   * for any other layering. Test files are exempt, and only changed files are judged.
   */
  public async imports(): Promise<CheckOutcome> {
    const modulePath = await this.#modulePath();
    if (modulePath === null) return unavailable("go.mod has no module directive");
    const core = this.#input("core_packages", []).filter((value) => value !== "disabled");
    const allowed = this.#input("core_allowed_imports", []).filter((value) => value !== "none");
    const deniedStandard = this.#input("core_denied_stdlib", []).filter((value) => value !== "none");
    const rules = this.#input("forbidden_imports", []).filter((value) => value !== "none").flatMap((rule) => {
      const [from, to] = rule.split("->").map((part) => part.trim());
      return from === undefined || to === undefined ? [] : [{ from, to, rule }];
    });
    if (core.length === 0 && rules.length === 0) return skipped("No dependency rule configured");
    const report = this.#input("on_violation", ["block"])[0] === "report";
    const notes: string[] = [];
    if (core.length > 0) {
      const listed = await this.#listPackages(["./..."]);
      if (!listed.some((entry) => core.some((pattern) => matchesPackagePattern(entry.dir, pattern)))) {
        notes.push(noCore(core));
      }
    }
    const sources = this.#changedGoFiles()
      .filter((file) => existsSync(join(this.#dir, file)))
      .filter(isProductionGoFile);
    if (sources.length === 0) return skipped(["No production Go file to judge", ...notes].join("; "));
    const violations: string[] = [];
    for (const file of sources) {
      const dir = packageDirectory(file);
      const inCore = core.some((pattern) => matchesPackagePattern(dir, pattern));
      const applicable = rules.filter((rule) => matchesPackagePattern(dir, rule.from));
      if (!inCore && applicable.length === 0) continue;
      const imports = goImports(await readFile(join(this.#dir, file), "utf8"));
      for (const imported of imports) {
        const internal = imported === modulePath || imported.startsWith(`${modulePath}/`);
        const target = internal ? imported.slice(modulePath.length + 1) || "." : null;
        if (inCore && isStandardLibrary(imported)) {
          if (deniedStandard.some((prefix) => imported === prefix || imported.startsWith(`${prefix}/`))) {
            violations.push(`${posix.join(this.#request.unitRoot, file)}: core imports ${imported}`);
          }
        } else if (inCore) {
          const allowedImport = target === null
            ? allowed.some((prefix) => imported === prefix || imported.startsWith(`${prefix}/`))
            : core.some((pattern) => matchesPackagePattern(target, pattern));
          if (!allowedImport) violations.push(`${posix.join(this.#request.unitRoot, file)}: core imports ${imported}`);
        }
        for (const rule of applicable) {
          if (target !== null && matchesPackagePattern(target, rule.to)) {
            violations.push(`${posix.join(this.#request.unitRoot, file)}: imports ${imported} (forbidden by "${rule.rule}")`);
          }
        }
      }
    }
    if (violations.length === 0) return passed(`Dependency rules hold for ${sources.length} file(s)`, notes);
    return report
      ? passed(`${violations.length} forbidden import(s) reported as debt (on_violation=report)`, [...violations, ...notes])
      : failed(`${violations.length} forbidden import(s)`, [...violations, ...notes]);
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
        : unavailable("deadcode could not analyze the module", output(result));
    }
    const found = lines(result.stdout).filter((line) => files.has(line.slice(0, line.indexOf(":"))));
    return found.length === 0
      ? passed(`No unreachable function in ${files.size} changed file(s)`)
      : failed(`${found.length} unreachable function(s) in changed files`, [
          ...found.map((line) => posix.join(this.#request.unitRoot, line)),
          "Delete the code, call it from a program, or, if a test is its only user, move it into the test.",
        ]);
  }

  /** Changed Go files whose `//go:build` line names one of `tags`. */
  async #filesNamingTags(tags: readonly string[]): Promise<string[]> {
    const files: string[] = [];
    for (const file of this.#changedGoFiles()) {
      const source = await readFile(join(this.#dir, file), "utf8").catch(() => "");
      if (namesTags(source, tags)) files.push(file);
    }
    return files;
  }

  /** Packages to vet and test: those that contain a changed Go file. */
  async #packages(): Promise<string[]> {
    const dirs = [...new Set(this.#changedGoFiles().map(packageDirectory))];
    if (dirs.length === 0) return [];
    const listed = await this.#listPackages(dirs.map(packagePattern));
    return listed.filter((entry) => entry.files > 0).map((entry) => packagePattern(entry.dir));
  }

  async #listPackages(patterns: readonly string[], tags: string | null = null): Promise<{ dir: string; files: number }[]> {
    const result = await this.#run(
      "go",
      ["list", "-e", ...(tags === null ? [] : [`-tags=${tags}`]), "-f", "{{.Dir}}\t{{len .GoFiles}}\t{{len .TestGoFiles}}\t{{len .XTestGoFiles}}", ...patterns],
      5 * minute,
    );
    return lines(result.stdout).flatMap((line) => {
      const [dir, ...counts] = line.split("\t");
      if (dir === undefined || !dir.startsWith(this.#dir)) return [];
      const relative = dir === this.#dir ? "." : dir.slice(this.#dir.length + 1).split("\\").join("/");
      return [{ dir: relative, files: counts.reduce((total, count) => total + Number(count), 0) }];
    });
  }

  async #tool(name: string): Promise<
    | { readonly status: "ready"; readonly prefix: readonly string[] }
    | { readonly status: "unavailable"; readonly outcome: CheckOutcome }
  > {
    const modfile = this.#input("tool_modfile", ["go.mod"])[0] ?? "go.mod";
    const prefix = ["tool", `-modfile=${modfile}`];
    const probe = await this.#run("go", [...prefix, "-n", name], minute);
    if (probe.exitCode === 0) return { status: "ready", prefix };
    return {
      status: "unavailable",
      outcome: unavailable(`${name} is not a tool of ${modfile}`, [
        `Pin it with: go get -tool -modfile=${modfile} <module>@<version>`,
      ]),
    };
  }

  /**
   * With a base to compare against, Gremlins v0.9.1 and later mutate only the changed lines
   * (`--diff`), so a run costs what the change touches instead of the whole package. The
   * project's thresholds are floors for whole-package runs and mean nothing on a handful of
   * mutants, so they are set to zero here; Railguard still judges every changed line itself.
   * Earlier versions match no file under `--diff` below the repository root, so they keep the
   * whole-package run.
   */
  async #gremlinsDiff(): Promise<readonly string[]> {
    const base = this.#request.changes.base;
    if (base === null) return [];
    const modfile = this.#input("tool_modfile", ["go.mod"])[0] ?? "go.mod";
    let source: string;
    try {
      source = await readFile(join(this.#dir, modfile), "utf8");
    } catch {
      return [];
    }
    const version = /github\.com\/go-gremlins\/gremlins\s+v(\d+)\.(\d+)\.(\d+)/u.exec(source)?.slice(1).map(Number);
    if (version === undefined || !atLeast(version, [0, 9, 1])) return [];
    return ["--diff", base, "--threshold-efficacy", "0", "--threshold-mcover", "0"];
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
    try {
      const source = await readFile(join(this.#dir, "go.mod"), "utf8");
      return /^\s*module\s+(?:"([^"]+)"|(\S+))/m.exec(source)?.slice(1).find((value) => value !== undefined) ?? null;
    } catch {
      return null;
    }
  }

  #changedGoFiles(): string[] {
    return [...this.#changed.keys()].filter((file) => file.endsWith(".go") && !ignoredByGo(file)).sort();
  }

  #dependenciesChanged(): boolean {
    return this.#changed.has("go.mod") || this.#changed.has("go.sum");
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
    return await this.#process.run(command, args, {
      cwd: this.#dir,
      timeoutMs,
      ...(env === undefined ? {} : { env }),
      ...(this.#request.signal === undefined ? {} : { signal: this.#request.signal }),
    });
  }
}

/**
 * The Go build cache mutants build in. Every mutant is new code that Go caches and never reuses,
 * so it must not reach the user's own cache; but an empty cache recompiles the standard library
 * and every dependency on each run. The cache under Railguard's cache root keeps what the tests
 * build, and each run removes its mutants' builds by name. Go itself trims entries unused for
 * days. One run holds it at a time, since a run removes what is new; a run that finds it held
 * builds in a cache of its own under `scratch`, removed with it.
 */
async function claimMutationCache(
  scratch: string,
): Promise<{ readonly dir: string; owns(): Promise<boolean>; release(): Promise<void> }> {
  const dir = join(railguardCacheRoot(process.env), "go-mutation");
  const lock = `${dir}.lock`;
  const own = { dir: join(scratch, "go-build"), owns: async () => true, release: async () => undefined };
  let token: string | null;
  try {
    await mkdir(dirname(dir), { recursive: true });
    token = await takeLock(lock);
  } catch {
    return own;
  }
  if (token === null) return own;
  const owns = async () => (await readFile(join(lock, "owner"), "utf8").catch(() => "")) === token;
  return {
    dir,
    owns,
    release: async () => {
      if (await owns()) await rm(lock, { recursive: true, force: true });
    },
  };
}

/**
 * Takes a lock directory, or one whose owner process is gone, and returns the token it wrote in
 * it. A run takes over a dead run's lock by moving it aside first: if what it moved is not the
 * lock it judged dead, another run took it in between, and it goes back where it was.
 */
async function takeLock(lock: string): Promise<string | null> {
  const token = `${process.pid} ${randomUUID()}`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await mkdir(lock);
      await writeFile(join(lock, "owner"), token);
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const content = await readFile(join(lock, "owner"), "utf8").catch(() => "");
    const owner = Number.parseInt(content, 10);
    if (Number.isInteger(owner) && owner > 0 && isAlive(owner)) return null;
    // No owner yet may mean another run is between its mkdir and its owner write.
    if (content === "" && Date.now() - (await stat(lock)).mtimeMs < minute) return null;
    const aside = `${lock}.${randomUUID()}`;
    try {
      await rename(lock, aside);
    } catch {
      continue;
    }
    if ((await readFile(join(aside, "owner"), "utf8").catch(() => "")) !== content) {
      await rename(aside, lock).catch(() => undefined);
      return null;
    }
    await rm(aside, { recursive: true, force: true });
  }
  return null;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Every file in a build cache, by path: Go names an entry by its content, so a new name is a new build. */
async function cacheFiles(dir: string): Promise<ReadonlySet<string>> {
  try {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    return new Set(entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)));
  } catch {
    return new Set();
  }
}

/**
 * Removes what the cache gained since `kept` was listed. By name, not by time: Go refreshes the
 * time of an entry it reuses, so a time cut would also remove the dependencies mutants reused.
 */
async function removeAddedFiles(dir: string, kept: ReadonlySet<string>): Promise<void> {
  for (const path of await cacheFiles(dir)) {
    if (!kept.has(path)) await rm(path, { force: true });
  }
}

interface LinePosition {
  readonly line: number;
  readonly column: number;
}

function linePosition(value: string): LinePosition {
  const [line = 0, column = 0] = value.split(":").map(Number);
  return { line, column };
}

function comparePositions(left: LinePosition, right: LinePosition): number {
  return left.line === right.line ? left.column - right.column : left.line - right.line;
}

interface MutantAt {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly type: string;
  readonly status: string;
}

function groupBy<T>(values: readonly T[], key: (value: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const value of values) groups.set(key(value), [...(groups.get(key(value)) ?? []), value]);
  return groups;
}

interface GremlinsReport {
  readonly files?: readonly {
    readonly file_name: string;
    readonly mutations?: readonly {
      readonly line: number;
      readonly column: number;
      readonly type: string;
      readonly status: string;
    }[];
  }[];
}

/** Whether a semantic version is at least another, compared part by part. */
function atLeast(version: readonly number[], minimum: readonly number[]): boolean {
  for (const [index, part] of minimum.entries()) {
    const value = version[index] ?? 0;
    if (value !== part) return value > part;
  }
  return true;
}

/** Whether a unit-relative package directory matches a Go package pattern such as `./internal/...`. */
export function matchesPackagePattern(dir: string, pattern: string): boolean {
  if (pattern === "./..." || pattern === "...") return true;
  if (pattern.endsWith("/...")) {
    const base = normalizePackage(pattern.slice(0, -"/...".length));
    return base === "." || dir === base || dir.startsWith(`${base}/`);
  }
  return dir === normalizePackage(pattern);
}

function normalizePackage(pattern: string): string {
  const value = pattern.replace(/^\.\//, "").replace(/\/$/, "");
  return value.length === 0 || value === "." ? "." : value;
}

function packageDirectory(file: string): string {
  return posix.dirname(file);
}

/** Whether a Go source's `//go:build` line names one of `tags`. */
function namesTags(source: string, tags: readonly string[]): boolean {
  const constraint = /^\/\/go:build (.*)$/mu.exec(source)?.[1] ?? "";
  return tags.some((tag) => new RegExp(`(?<![\\w.])${tag.replace(/\./gu, "\\.")}(?![\\w.])`, "u").test(constraint));
}

function packagePattern(dir: string): string {
  return dir === "." ? "." : `./${dir}`;
}

function mutationFile(fileName: string, dir: string, modulePath: string | null, unitDir: string): string {
  if (fileName.startsWith(`${unitDir}/`)) return fileName.slice(unitDir.length + 1);
  if (modulePath !== null && fileName.startsWith(`${modulePath}/`)) return fileName.slice(modulePath.length + 1);
  return fileName.includes("/") ? fileName : posix.join(dir, fileName);
}

/** Import paths declared by a Go source file. */
export function goImports(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const imports: string[] = [];
  for (const block of code.matchAll(/\bimport\s*\(([^)]*)\)/g)) {
    for (const spec of block[1]!.matchAll(/"([^"]+)"/g)) imports.push(spec[1]!);
  }
  for (const single of code.matchAll(/\bimport\s+(?:[A-Za-z_.][A-Za-z0-9_]*\s+)?"([^"]+)"/g)) {
    imports.push(single[1]!);
  }
  return [...new Set(imports)];
}

/** Standard-library import paths have no dot in their first element. */
function isStandardLibrary(path: string): boolean {
  return !(path.split("/")[0] ?? "").includes(".");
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

function numberParam(value: string | number | boolean | undefined, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}

function chunks<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

function lines(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}

/**
 * What `go test -json` reports. Only leaf tests count: Go reports a parent as passed when every
 * subtest skipped, and a package whose tests all skipped as passing. `silentSuites` counts packages
 * that ran without reporting any test, as when TestMain exits before running them.
 */
function endToEndRun(stdout: string): TestRun & { output: string[] } {
  const passedTests = new Set<string>();
  const skippedTests = new Set<string>();
  const named = new Set<string>();
  const ranPackages = new Set<string>();
  const testedPackages = new Set<string>();
  const reasons = new Map<string, string>();
  const text: string[] = [];
  for (const line of lines(stdout)) {
    let event: { Action?: string; Package?: string; Test?: string; Output?: string };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      text.push(line);
      continue;
    }
    if (typeof event.Output === "string") {
      text.push(event.Output.replace(/\n$/u, ""));
      const reason = /^\s+\S+\.go:\d+: (.*)$/u.exec(event.Output.replace(/\n$/u, ""));
      if (event.Test !== undefined && reason?.[1] !== undefined) reasons.set(`${event.Package}\t${event.Test}`, reason[1]);
    }
    if (event.Test === undefined) {
      if (event.Action === "pass" && event.Package !== undefined) ranPackages.add(event.Package);
      continue;
    }
    const key = `${event.Package}\t${event.Test}`;
    named.add(key);
    testedPackages.add(event.Package ?? "");
    if (event.Action === "pass") passedTests.add(key);
    if (event.Action === "skip") skippedTests.add(key);
  }
  const leaf = (key: string) => ![...named].some((other) => other.startsWith(`${key}/`));
  const cases: TestCase[] = [];
  for (const [status, keys] of [["passed", passedTests], ["skipped", skippedTests]] as const) {
    for (const key of [...keys].filter(leaf)) {
      const [pkg, test] = key.split("\t");
      const reason = status === "skipped" ? reasons.get(key) : undefined;
      cases.push({ id: `${pkg} ${test}`, status, ...(reason === undefined ? {} : { reason }) });
    }
  }
  return {
    cases,
    silentSuites: [...ranPackages].filter((pkg) => !testedPackages.has(pkg)).length,
    output: text.slice(-80),
  };
}

function output(result: ProcessResult): string[] {
  const text = `${result.stdout}\n${result.stderr}`.trim();
  const all = text.length === 0 ? [] : text.split("\n");
  const tail = all.slice(-60);
  return [
    ...(result.timedOut ? ["The command timed out."] : []),
    ...(all.length > tail.length ? [`… ${all.length - tail.length} earlier line(s) omitted`] : []),
    ...tail,
  ];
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
