import { posix } from "node:path";
import type { FullCheck, FullCheckRequest } from "../../../domain/verification/checks.js";
import { coverageLimits } from "../../../domain/verification/coverage.js";
import { shellQuote, skippedStep } from "../../../domain/verification/verify-script.js";
import coverageFiles from "./coverage-files.sh";
import gremlinsReport from "./gremlins/main.go";
import importsSource from "./imports/main.go";
import e2eSource from "./e2e/main.go";

/** Before v0.9.1, `--diff` matched no file below the repository root and a run could pass without judging a mutant. */
export const oldGremlins = /^v0\.(?:[0-8]\.|9\.0(?:$|-))/u;
export const gremlinsTooOld = "Mutation checks need Gremlins v0.9.1 or later; update the pinned tool";

/** Ask Go for the selected version. Excludes and comments in go.mod are not pins. */
export function gremlinsVersion(modfile: string): string[] {
  return [
    "list", "-m", `-modfile=${modfile}`, "-f", "{{if .Replace}}{{.Replace.Version}}{{else}}{{.Version}}{{end}}",
    "github.com/go-gremlins/gremlins",
  ];
}

/** golang.org/x/tools' deadcode, pinned: `go run` fetches and verifies it like any module. */
export const deadcodeModule = "golang.org/x/tools/cmd/deadcode@v0.53.0";

// go list -m lists every workspace module. Isolate only this identity lookup.
const moduleIdentity = "module=$(GOWORK=off go list -m) || exit 1";

export const noGoBranches = "Go cover profiles measure statements, not branches. Set branch_min to disabled.";

/** Why dead code detection has nothing to start from. */
export const noProgram = "No main package in dead_code_roots: deadcode needs a program to start from";

/**
 * Shell that judges a whole Go module from its root, for the repository's verify script. Inputs
 * and thresholds are written into the script, so CI needs only Go and the module's pinned tools.
 */
export function goFullCheck(kind: string, request: FullCheckRequest): FullCheck {
  const input = (id: string, fallback: readonly string[]) => request.inputs[id] ?? fallback;
  const words = (values: readonly string[]) => values.map(shellQuote).join(" ");
  const modfile = input("tool_modfile", ["go.mod"])[0] ?? "go.mod";
  // A shared policy pins the tools of the repositories that pin none.
  const shared = request.sharedConfiguration === undefined ? null : sharedToolModfile(request.sharedConfiguration);
  const selected = shared === null ? shellQuote(modfile) : '"$modfile"';
  const tool = (name: string) =>
    (shared === null ? "" : `modfile=${shellQuote(modfile)}\ngo tool -modfile="$modfile" -n ${name} >/dev/null 2>&1 || modfile=${shellQuote(shared)}\n`) +
    `go tool -modfile=${selected} -n ${name} >/dev/null 2>&1 ||\n` +
    `  unavailable ${shellQuote(`${name} is not a tool of ${modfile}; pin it with: go get -tool -modfile=${modfile} <module>@<version>`)}`;
  const run = (name: string) => `go tool -modfile=${selected} ${name}`;
  const testPackages = words(input("test_packages", ["./..."]));
  switch (kind) {
    case "go-format":
      return script(
        'listed=$(gofmt -l .) || { echo "gofmt could not read the sources" >&2; exit 1; }',
        // The Go tool ignores vendor, testdata and directories that start with . or _; gofmt on
        // Windows separates paths with a backslash.
        // A directory with its own go.mod is checked as its own unit, and one with its own .git is
        // another repository, such as a submodule.
        "nested=$(find . \\( -name go.mod -o -name .git \\) | sed 's|^\\./||; s|[^/]*$||') || exit 1",
        `unformatted=$(printf '%s\\n' "$listed" | tr '\\\\' / | nested="$nested" awk -F/ 'BEGIN { n = split(ENVIRON["nested"], other, "\\n") } NF { for (i = 1; i < NF; i++) if ($i == "vendor" || $i == "testdata" || $i ~ /^[._]/) next; for (i = 1; i <= n; i++) if (other[i] != "" && index($0, other[i]) == 1) next; print }') ||`,
        '  { echo "gofmt output could not be filtered" >&2; exit 1; }',
        '[ -z "$unformatted" ] || { echo "Go files need gofmt -w:" >&2; echo "$unformatted" >&2; exit 1; }',
      );
    case "go-vet":
      return script(
        `go vet ${testPackages} || exit 1`,
        ...input("build_tags", []).filter(tags => tags !== "none").map(tags =>
          `go vet -tags=${shellQuote(tags)} ${testPackages} || exit 1`),
      );
    case "go-test":
      return script(`go test -count=1${request.params.race === true ? " -race -shuffle=on" : ""} ${testPackages} || exit 1`);
    case "go-mod-verify":
      return script("go mod verify || exit 1");
    case "golangci-lint":
      return script(
        "config=",
        `for candidate in ${golangciCandidates(request.sharedConfiguration)}; do`,
        '  if [ -f "$candidate" ]; then config=$candidate; break; fi',
        "done",
        '[ -n "$config" ] || unavailable "No golangci-lint configuration in the module root; create .golangci.yml (the configure-go-quality skill provides the default)."',
        tool("golangci-lint"),
        `${run("golangci-lint")} run ${golangciWait} --config "$config" ./... || exit 1`,
      );
    case "go-coverage":
      return coverage(request, words, input);
    case "govulncheck":
      return script(tool("govulncheck"), `${run("govulncheck")} ./... || exit 1`);
    case "go-fuzz": {
      const cases = input("cases", ["disabled"]).filter((value) => value !== "disabled");
      if (cases.length === 0) return skipped("No fuzz case configured");
      return script(...cases.map((value) => {
        const [pkg = "", target = "", duration = ""] = value.split(":");
        return `go test -run='^$' -fuzz=${shellQuote(`^${target}$`)} -fuzztime=${shellQuote(duration)} ${shellQuote(pkg)} || exit 1`;
      }));
    }
    case "go-mutation": {
      const packages = input("packages", ["./..."]);
      const skip = (reason: string) => `{ echo ${shellQuote(reason)}; echo "${skippedStep}"; exit 0; }`;
      return script(
        "set --",
        ...packages.map(pattern => {
          const [here, ...others] = goScopeDirectories(pattern, request);
          const add = `set -- "$@" ${shellQuote(pattern)}`;
          if (here === undefined) return add;
          const elsewhere = request.sharedConfiguration !== undefined ? ":"
            : [...others.map(directory => `[ -d ${shellQuote(directory)} ]`), `unavailable ${shellQuote(goScopeMissing(pattern))}`].join(" || ");
          return `if [ -d ${shellQuote(here)} ]; then ${add}; else ${elsewhere}; fi`;
        }),
        `[ "$#" -gt 0 ] || ${skip(goScopeElsewhere(packages))}`,
        tool("gremlins"),
        // Every mutant is new code that Go caches and never reuses, and Go's cache has no size
        // limit. Mutants build in a cache of their own, removed on exit.
        'scratch=$(mktemp -d) || exit 4',
        'trap \'rm -rf "$scratch"\' EXIT',
        moduleIdentity,
        `version=$(GOWORK=off go ${gremlinsVersion(modfile).map(word => word.startsWith("-modfile=") ? `-modfile=${selected}` : shellQuote(word)).join(" ")}) || exit 1`,
        `case "$version" in v0.[0-8].*|v0.9.0|v0.9.0-*) unavailable ${shellQuote(gremlinsTooOld)} ;; esac`,
        `packages=$(go list -f '{{.ImportPath}}' "$@") || exit 1`,
        `[ -n "$packages" ] || ${skip("No package in the mutation scope")}`,
        "index=0",
        // Import paths have no whitespace and stay stable across worktree aliases.
        "set -f",
        "for pkg in $packages; do",
        '  case "$pkg" in "$module") package=. ;; "$module"/*) package="./${pkg#"$module"/}" ;; *) echo "Outside this module: $pkg" >&2; exit 1 ;; esac',
        '  index=$((index + 1))',
        '  report="$scratch/$index.json"',
        "  set --",
        "  [ ! -f .gremlins.yaml ] || set -- --config .gremlins.yaml",
        `  GOCACHE="$scratch/go-build" ${run("gremlins")} "$@" unleash -o "$report" "$package" || { echo "Gremlins failed for $package" >&2; exit 1; }`,
        '  [ -f "$report" ] || { echo "Gremlins wrote no report for $package" >&2; exit 1; }',
        "done",
        "set +f",
        'set -- "$scratch"/*.json',
        `printf '%s' ${shellQuote(gremlinsReport.replace(/^\t+/gm, tabs => "  ".repeat(tabs.length)))} > "$scratch/main.go" || exit 1`,
        'go run "$scratch/main.go" "$@" || exit 1',
      );
    }
    case "go-e2e": {
      const packages = input("packages", ["disabled"]).filter((value) => value !== "disabled");
      if (packages.length === 0) return skipped("No end-to-end package configured");
      return { kind: "script", helpers: [goE2eRunner], body: `railguard_go_e2e ${words(packages)} 2>&1` };
    }
    case "go-imports":
      return goImportsCheck(request.inputs);
    case "go-deadcode": {
      const roots = input("dead_code_roots", ["./..."]).filter((value) => value !== "disabled");
      if (roots.length === 0) return skipped("Dead code detection is disabled");
      return script(
        'errors=$(mktemp) || exit 4',
        'trap \'rm -f "$errors"\' EXIT',
        `if found=$(go run ${deadcodeModule} ${words(roots)} 2>"$errors"); then`,
        '  [ -z "$found" ] || { echo "Functions no program reaches; delete them, call them from a program, or move a test-only helper into its test:" >&2; printf \'%s\\n\' "$found" >&2; exit 1; }',
        "elif grep -q 'no main packages' \"$errors\"; then",
        `  echo ${shellQuote(noProgram)}`,
        "else",
        '  cat "$errors" >&2',
        '  unavailable "deadcode could not analyze the module"',
        "fi",
      );
    }
    default:
      return script(`unavailable ${shellQuote(`Unknown Go check kind ${kind}`)}`);
  }
}

/**
 * One set of inputs serves every module of the profile, and a folder it names may be in only some
 * of them. Where the pattern's folder would be: in this module first, then in the others. Empty
 * for the module's root and for an import path, which Go resolves.
 */
export function goScopeDirectories(pattern: string, { unitRoot = ".", roots = [] }: Pick<FullCheckRequest, "unitRoot" | "roots">): string[] {
  const wildcard = pattern.indexOf("...");
  const directory = wildcard < 0 ? pattern : pattern.slice(0, pattern.lastIndexOf("/", wildcard) + 1);
  if (!/^\.\/+[^/]/u.test(directory)) return [];
  return [".", ...roots.filter(root => root !== unitRoot).map(root => posix.relative(unitRoot, root))]
    .map(root => `./${posix.join(root, directory)}`);
}

export const goScopeMissing = (pattern: string) => `No Go module here has ${pattern}; correct it in the profile's inputs`;
export const goScopeElsewhere = (patterns: readonly string[]) => `This module has none of ${patterns.join(", ")}`;

/** go list reports .Match after cleaning paths, preserving the ./ marker for local patterns. */
export function cleanGoPattern(pattern: string): string {
  const name = posix.normalize(pattern).replace(/\/$/u, "");
  return pattern.startsWith("./") && name !== "." && !name.startsWith("../") && name !== ".." ? "./" + name : name;
}

/**
 * Statement coverage of the core packages and of the remaining measured packages, from one run that
 * instruments both sets. A file belongs to the core when its package matches core_packages.
 */
function coverage(
  request: FullCheckRequest,
  words: (values: readonly string[]) => string,
  input: (id: string, fallback: readonly string[]) => readonly string[],
): FullCheck {
  const coverPackages = [...new Set([
    ...input("core_cover_packages", ["./internal/core/..."]),
    ...input("overall_cover_packages", ["./cmd/...", "./internal/..."]),
  ])];
  const core = input("core_packages", []).map(cleanGoPattern);
  const limits = coverageLimits(request);
  if (limits.branch !== null) return script(`unavailable ${shellQuote(noGoBranches)}`);
  const body = [
    moduleIdentity,
    "profile=$(mktemp) || exit 4",
    'trap \'rm -f "$profile"\' EXIT',
    `go test -count=1 -covermode=set -coverpkg=${shellQuote(coverPackages.join(","))} -coverprofile="$profile" ${words(input("test_packages", ["./..."]))}`,
    "tests=$?",
    '[ -s "$profile" ] || { echo "Tests did not produce a coverage profile" >&2; exit 1; }',
    '[ -z "${COVERAGE_PROFILE:-}" ] || cp "$profile" "$COVERAGE_PROFILE" || exit 1',
    '[ "$tests" -eq 0 ] || echo "Some tests failed; coverage only counts the tests that ran." >&2',
    // core_packages is a policy. Bare directories are relative to this module.
    "set --",
    `for pattern in ${words(core)}; do`,
    '  case "$pattern" in "$module"|"$module"/*|.|./*) ;; *) pattern="./$pattern" ;; esac',
    '  set -- "$@" "$pattern"',
    "done",
    "listing=",
    `if [ "$#" -gt 0 ]; then listing=$(go list -e -find -f '{{.ImportPath}} {{join .Match " "}}' "$@") || exit 1; fi`,
    `printf '%s\\n' "$listing" | awk -v core="$*" \\`,
    `  -v core_min=${limits.core} -v other_min=${limits.other} '`,
    '  FILENAME == "-" { for (i = 2; i <= NF; i++) matches[$1, $i] = 1; next }',
    // The path may contain spaces. Only the final two fields are counters.
    "  FNR > 1 {",
    "    block = $0; sub(/ [0-9]+ [0-9]+$/, \"\", block)",
    "    if (block == $0) { invalid = 1; next }",
    "    statements[block] = $(NF-1)",
    "    if ($NF > 0) hit[block] = 1",
    "  }",
    "  END {",
    '    if (invalid) { print "Invalid Go coverage record" > "/dev/stderr"; exit 1 }',
    '    n = split(core, patterns, " ")',
    "    for (block in statements) {",
    "      if (statements[block] == 0) continue",
    '      file = block; sub(/:[0-9.,]+$/, "", file)',
    "      counted = hit[block] ? statements[block] : 0",
    // Record every matched pattern, but count a block only once when scopes overlap.
    '      dir = file; sub("/[^/]+$", "", dir)',
    "      for (i = 1; i <= n; i++) if ((dir, patterns[i]) in matches) in_core[dir] = measured[i] = 1",
    "      if (in_core[dir]) { core_total += statements[block]; core_covered += counted }",
    "      else { other_total += statements[block]; other_covered += counted }",
    "    }",
    '    printf "Coverage: core %s, other %s\\n", tally(core_covered, core_total), tally(other_covered, other_total)',
    "    failed = 0",
    '    if (core_total + other_total == 0 && (core_min > 0 || other_min > 0)) { print "No measurable statements in the coverage profile. Check the package scopes." > "/dev/stderr"; exit 1 }',
    '    if (core_min > 0) for (i = 1; i <= n; i++) if (!measured[i]) { print "No measurable statements for core_packages " patterns[i] > "/dev/stderr"; failed = 1 }',
    '    if (core_total > 0 && core_covered * 100 < core_total * core_min) { printf "core statements are below the required %d%%\\n", core_min > "/dev/stderr"; failed = 1 }',
    '    if (other_total > 0 && other_covered * 100 < other_total * other_min) { printf "other statements are below the required %d%%\\n", other_min > "/dev/stderr"; failed = 1 }',
    "    exit failed",
    "  }",
    '  function tally(covered, total) { return total == 0 ? "n/a" : sprintf("%.1f%% (%d/%d)", covered * 100 / total, covered, total) }',
    `' - "$profile" || exit 1`,
    '[ "$tests" -eq 0 ] || exit 1',
    `railguard_go_coverage_files "$module" full "$profile" ${words(coverPackages)}`,
  ].join("\n");
  return { kind: "script", helpers: [coverageFiles], body };
}

/** Use the same policy and package resolution for changed files and CI. */
export function goImportsCheck(
  inputs: FullCheckRequest["inputs"], change?: { files: string; root: string },
): FullCheck {
  const values = (key: string) => (inputs[key] ?? []).filter(value => value !== "none");
  const core = (inputs.core_packages ?? []).filter(value => value !== "disabled");
  const rules = values("forbidden_imports").map(rule => rule.split("->").map(side => side.trim()));
  if (!core.length && !rules.length) return skipped("No dependency rule configured");
  const policy = {
    core, rules, allowed: values("core_allowed_imports"), denied: values("core_denied_stdlib"),
    report: inputs.on_violation?.[0] === "report", ...change,
  };
  return {
    kind: "script",
    helpers: [goImportsRunner],
    body: `railguard_go_imports ${shellQuote(JSON.stringify(policy))}`,
  };
}

const goImportsRunner = `railguard_go_imports() {
  ${moduleIdentity}
  scratch=$(mktemp -d) || exit 4
  trap 'rm -rf "$scratch"' EXIT
  cat > "$scratch/main.go" <<'RAILGUARD_GO'
${importsSource.trimEnd()}
RAILGUARD_GO
  go build -o "$scratch/imports" "$scratch/main.go" || exit 4
  "$scratch/imports" "$module" "$1"
}`;

// Build outside the checkout. Unlike go run, the executable preserves the
// distinction between failed (1) and unavailable (4). Go caches the compilation.
export const goE2eRunner = `railguard_go_e2e() {
  scratch=$(mktemp -d) || exit 4
  trap 'rm -rf "$scratch"' EXIT
  cat > "$scratch/main.go" <<'RAILGUARD_GO'
${e2eSource.trimEnd()}
RAILGUARD_GO
  go build -o "$scratch/e2e" "$scratch/main.go" || exit 4
  if [ -z "\${DOCKER_HOST:-}" ] && command -v docker >/dev/null 2>&1; then
    DOCKER_HOST=$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null) && export DOCKER_HOST
  fi
  export TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE="\${TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE:-/var/run/docker.sock}"
  "$scratch/e2e" "$@"
}`;

function script(...lines: string[]): FullCheck {
  return { kind: "script", body: lines.join("\n") };
}

function skipped(reason: string): FullCheck {
  return { kind: "skipped", reason };
}

/** The module that pins the tools of the repositories that pin none, next to a shared policy. */
export function sharedToolModfile(directory: string): string {
  return `${directory}/go.mod`;
}

/** Another worktree may be linting: wait for its lock instead of failing. */
export const golangciWait = "--allow-serial-runners";

/** The module's own configuration first, then the one a shared policy keeps for its repositories. */
function golangciCandidates(shared: string | undefined): string {
  const names = [".golangci.yml", ".golangci.yaml", ".golangci.toml", ".golangci.json"];
  return [...names, ...(shared === undefined ? [] : names.map(name => shellQuote(`${shared}/${name}`)))].join(" ");
}
