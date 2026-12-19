import type { FullCheck, FullCheckRequest } from "../../../domain/verification/checks.js";
import { shellQuote } from "../../../domain/verification/verify-script.js";

/**
 * Settings forced on every Gremlins run. A non-zero `test-cpu` makes Gremlins v0.6 pass `-cpu N`
 * to `go test` as one argument, so every test run fails to start and every covered mutant reads
 * as KILLED.
 */
export const gremlinsOverrides = ["--test-cpu=0"] as const;

/** golang.org/x/tools' deadcode, pinned: `go run` fetches and verifies it like any module. */
export const deadcodeModule = "golang.org/x/tools/cmd/deadcode@v0.53.0";

/** Why dead code detection has nothing to start from. */
export const noProgram = "No main package in dead_code_roots: deadcode needs a program to start from";

/** Why a core rule judged nothing, which must not read as a core that holds. */
export function noCore(core: readonly string[]): string {
  return `No package matches core_packages ${core.join(" ")}: the core is not judged; point core_packages at the packages that will form it, with on_violation=report while they migrate`;
}

/**
 * Shell that judges a whole Go module from its root, for the repository's verify script. Inputs
 * and thresholds are written into the script, so CI needs only Go and the module's pinned tools.
 */
export function goFullCheck(kind: string, request: FullCheckRequest): FullCheck {
  const input = (id: string, fallback: readonly string[]) => request.inputs[id] ?? fallback;
  const words = (values: readonly string[]) => values.map(shellQuote).join(" ");
  const modfile = input("tool_modfile", ["go.mod"])[0] ?? "go.mod";
  const tool = (name: string) =>
    `go tool -modfile=${shellQuote(modfile)} -n ${name} >/dev/null 2>&1 ||\n` +
    `  unavailable ${shellQuote(`${name} is not a tool of ${modfile}; pin it with: go get -tool -modfile=${modfile} <module>@<version>`)}`;
  const run = (name: string) => `go tool -modfile=${shellQuote(modfile)} ${name}`;
  const testPackages = words(input("test_packages", ["./..."]));
  switch (kind) {
    case "go-format":
      return script(
        'listed=$(gofmt -l .) || { echo "gofmt could not read the sources" >&2; exit 1; }',
        // The Go tool ignores vendor, testdata and directories that start with . or _; gofmt on
        // Windows separates paths with a backslash.
        `unformatted=$(printf '%s\\n' "$listed" | tr '\\\\' / | awk -F/ 'NF { for (i = 1; i < NF; i++) if ($i == "vendor" || $i == "testdata" || $i ~ /^[._]/) next; print }') ||`,
        '  { echo "gofmt output could not be filtered" >&2; exit 1; }',
        '[ -z "$unformatted" ] || { echo "Go files need gofmt -w:" >&2; echo "$unformatted" >&2; exit 1; }',
      );
    case "go-vet":
      return script(
        `go vet ${testPackages} || exit 1`,
        // A suite behind a build tag, such as e2e, is vetted (and so type-checked) with its tag.
        ...input("build_tags", []).filter((value) => value !== "none").map((tags) =>
          `if grep -rqs --include='*.go' ${tags.split(",").map((tag) => `-e ${shellQuote(`^//go:build.*${tag}`)}`).join(" ")} .; then\n` +
          `  go vet -tags=${shellQuote(tags)} ${testPackages} || exit 1\n` +
          "fi"),
      );
    case "go-test":
      return script(`go test -count=1${request.params.race === true ? " -race -shuffle=on" : ""} ${testPackages} || exit 1`);
    case "go-mod-verify":
      return script("go mod verify || exit 1");
    case "golangci-lint":
      return script(
        "config=",
        "for candidate in .golangci.yml .golangci.yaml .golangci.toml .golangci.json; do",
        '  if [ -f "$candidate" ]; then config=$candidate; break; fi',
        "done",
        '[ -n "$config" ] || unavailable "No golangci-lint configuration in the module root; create .golangci.yml (the configure-go-quality skill provides the default)."',
        tool("golangci-lint"),
        `${run("golangci-lint")} run --config "$config" ./... || exit 1`,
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
    case "go-mutation":
      return script(
        tool("gremlins"),
        // Every mutant is new code that Go caches and never reuses, and Go's cache has no size
        // limit. Mutants build in a cache of their own, removed on exit.
        'scratch=$(mktemp -d) || exit 4',
        'trap \'rm -rf "$scratch"\' EXIT',
        'report="$scratch/report.json"',
        'GOCACHE="$scratch/go-build"',
        "export GOCACHE",
        `go tool -modfile=${shellQuote(modfile)} -n gremlins >/dev/null || exit 1`,
        `packages=$(go list -e -f '{{.Dir}}' ${words(input("packages", ["./..."]))}) || exit 1`,
        '[ -n "$packages" ] || { echo "No package in the mutation scope"; exit 0; }',
        "survivors=0",
        // `go list` prints one directory per line, and a directory may hold spaces or glob characters.
        "set -f",
        'IFS=$(printf "\\n_"); IFS=${IFS%_}',
        "for dir in $packages; do",
        "  unset IFS",
        '  if [ "$dir" = "$PWD" ]; then package=.; else package="./${dir#"$PWD"/}"; fi',
        '  rm -f "$report"',
        "  set --",
        "  [ ! -f .gremlins.yaml ] || set -- --config .gremlins.yaml",
        // What the package's tests build is reused by every mutant: build it before the marker,
        // so only the mutants' builds come after it and are removed once the package is judged.
        '  go test -c -cover -o "$scratch/" "$package" >/dev/null 2>&1',
        '  : > "$scratch/marker"',
        `  ${run("gremlins")} "$@" unleash ${words(gremlinsOverrides)} -o "$report" "$package" || { echo "Gremlins failed for $package" >&2; exit 1; }`,
        '  find "$GOCACHE" -type f -newer "$scratch/marker" -exec rm -f {} +',
        // A package without statements, such as one that only declares types, has no mutant.
        '  [ -s "$report" ] || continue',
        `  lived=$(grep -Eo '"status"[[:space:]]*:[[:space:]]*"(LIVED|NOT COVERED)"' "$report" | wc -l)`,
        "  survivors=$((survivors + lived))",
        "done",
        "set +f",
        '[ "$survivors" -eq 0 ] || { echo "$survivors mutant(s) survived or were not covered" >&2; exit 1; }',
      );
    case "go-e2e": {
      const packages = input("packages", ["disabled"]).filter((value) => value !== "disabled");
      if (packages.length === 0) return skipped("No end-to-end package configured");
      return script(
        // Testcontainers finds a non-default Docker (Colima, rootless) through the active context.
        'if [ -z "${DOCKER_HOST:-}" ] && command -v docker >/dev/null 2>&1; then',
        "  DOCKER_HOST=$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null) && export DOCKER_HOST",
        "fi",
        'TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE="${TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE:-/var/run/docker.sock}"',
        "export TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE",
        // Go reports a package whose tests all skipped, or one without tests, as passing: at least
        // one leaf test (a parent passes when every subtest skips) must pass.
        // Only tests in files that build with the e2e tag, in the packages that hold them, are the
        // suite: an untagged unit test beside them, or of the same name in another package, would
        // otherwise pass for it.
        `listed=$(go list -tags=e2e -f '{{.ImportPath}}|{{.Dir}}' ${words(packages)}) || exit 4`,
        "found=$(printf '%s\\n' \"$listed\" | while IFS='|' read -r pkg dir; do",
        '  for file in "$dir"/*_test.go; do',
        "    [ -f \"$file\" ] && grep -Eq '^//go:build(.*[^A-Za-z0-9_.])?e2e([^A-Za-z0-9_.].*)?$' \"$file\" || continue",
        "    echo \"P $pkg\"",
        "    sed -n 's/^func[[:space:]][[:space:]]*\\(Test[A-Za-z0-9_]*\\)[[:space:]]*(.*/N \\1/p' \"$file\"",
        "  done",
        "done)",
        "names=$(printf '%s\\n' \"$found\" | sed -n 's/^N //p' | grep -vx TestMain | sort -u | paste -sd '|' -)",
        "tagged=$(printf '%s\\n' \"$found\" | sed -n 's/^P //p' | sort -u | tr '\\n' ' ')",
        'if [ -z "$names" ]; then',
        `  echo "railguard: no end-to-end test ran: no test file in these packages builds with the e2e tag; add the suite or set packages to disabled" >&2`,
        "  exit 1",
        "fi",
        "run=$(mktemp) || exit 4",
        // Each package runs the tests its own tagged files declare: a unit test there that shares
        // its name with another package's end-to-end test is not one.
        "status=0",
        "for pkg in $tagged; do",
        "  own=$(printf '%s\\n' \"$found\" | awk -v p=\"$pkg\" '$1 == \"P\" { on = ($2 == p) } $1 == \"N\" && on && $2 != \"TestMain\" { print $2 }' | sort -u | paste -sd '|' -)",
        '  [ -n "$own" ] || continue',
        '  go test -v -count=1 -tags=e2e -timeout=5m "-run=^(?:$own)$" "$pkg" >>"$run" 2>&1 || status=1',
        "done",
        'cat "$run"',
        'if [ "$status" -ne 0 ]; then rm -f "$run"; exit 1; fi',
        "awk '",
        "  /^[ \t]*--- (PASS|SKIP): / { seen[$3] = 1; if ($2 == \"PASS:\") passed[$3] = 1; else skipped = 1 }",
        "  /^ok[ \t]/ { ran = 1 }",
        "  END {",
        "    for (name in passed) {",
        "      leaf = 1",
        "      for (other in seen) if (index(other, name \"/\") == 1) { leaf = 0; break }",
        "      if (leaf) exit 0",
        "    }",
        "    exit (skipped || ran) ? 3 : 1",
        "  }",
        "' \"$run\"",
        "verdict=$?",
        'rm -f "$run"',
        'if [ "$verdict" -eq 0 ]; then exit 0; fi',
        'if [ "$verdict" -eq 3 ]; then',
        `  echo "railguard: no end-to-end test passed: every test was skipped, or TestMain skipped the suite" >&2`,
        "  exit 4",
        "fi",
        `echo "railguard: no end-to-end test ran; add the suite or set packages to disabled" >&2`,
        "exit 1",
      );
    }
    case "go-imports":
      return imports(input);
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
 * Statement coverage of the core packages and of every measured package, from one run that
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
  const number = (value: unknown, fallback: number) => (typeof value === "number" ? value : fallback);
  return script(
    "module=$(go list -m) || exit 1",
    "profile=$(mktemp) || exit 4",
    'trap \'rm -f "$profile"\' EXIT',
    `go test -count=1 -covermode=set -coverpkg=${shellQuote(coverPackages.join(","))} -coverprofile="$profile" ${words(input("test_packages", ["./..."]))}`,
    "tests=$?",
    '[ -s "$profile" ] || { echo "Tests did not produce a coverage profile" >&2; exit 1; }',
    '[ -z "${COVERAGE_PROFILE:-}" ] || cp "$profile" "$COVERAGE_PROFILE" || exit 1',
    '[ "$tests" -eq 0 ] || echo "Some tests failed; coverage only counts the tests that ran." >&2',
    `awk -v module="$module" -v core=${shellQuote(input("core_packages", []).join(" "))} \\`,
    `  -v core_min=${number(request.params.core_min, 100)} -v overall_min=${number(request.params.overall_min, 85)} '`,
    packagePatternAwk,
    "  NR > 1 && NF == 3 {",
    "    statements[$1] = $2",
    "    if ($3 > 0) hit[$1] = 1",
    "  }",
    "  END {",
    "    for (block in statements) {",
    "      if (statements[block] == 0) continue",
    '      file = block; sub(/:[0-9.,]+$/, "", file)',
    "      counted = hit[block] ? statements[block] : 0",
    "      all_total += statements[block]; all_covered += counted",
    "      if (matches_any(package_dir(file), core)) { core_total += statements[block]; core_covered += counted }",
    "    }",
    '    printf "Coverage: core %s, overall %s\\n", tally(core_covered, core_total), tally(all_covered, all_total)',
    "    failed = 0",
    '    if (core_total > 0 && core_covered * 100 < core_total * core_min) { printf "core statements are below the required %d%%\\n", core_min > "/dev/stderr"; failed = 1 }',
    '    if (all_total > 0 && all_covered * 100 < all_total * overall_min) { printf "all statements are below the required %d%%\\n", overall_min > "/dev/stderr"; failed = 1 }',
    "    exit failed",
    "  }",
    '  function tally(covered, total) { return total == 0 ? "n/a" : sprintf("%.1f%% (%d/%d)", covered * 100 / total, covered, total) }',
    `' "$profile" || exit 1`,
  );
}

/**
 * Dependency direction from `go list`: a core package imports only the standard library (minus
 * core_denied_stdlib), other core packages and core_allowed_imports; forbidden_imports adds
 * `from -> to` rules between packages of the module. Test imports are exempt.
 */
function imports(input: (id: string, fallback: readonly string[]) => readonly string[]): FullCheck {
  const core = input("core_packages", []).filter((value) => value !== "disabled");
  const allowed = input("core_allowed_imports", []).filter((value) => value !== "none");
  const denied = input("core_denied_stdlib", []).filter((value) => value !== "none");
  const rules = input("forbidden_imports", []).filter((value) => value !== "none")
    .map((rule) => rule.split("->").map((part) => part.trim()).join(">"));
  if (core.length === 0 && rules.length === 0) return skipped("No dependency rule configured");
  const report = input("on_violation", ["block"])[0] === "report";
  return script(
    "module=$(go list -m) || exit 1",
    "listing=$(go list -e -f '{{.ImportPath}}{{range .Imports}} {{.}}{{end}}' ./...) || exit 1",
    `printf '%s\\n' "$listing" | awk -v module="$module" -v core=${shellQuote(core.join(" "))} \\`,
    `  -v allowed=${shellQuote(allowed.join(" "))} -v denied=${shellQuote(denied.join(" "))} -v rules=${shellQuote(rules.join(" "))} \\`,
    `  -v report=${report ? 1 : 0} -v no_core=${shellQuote(core.length === 0 ? "" : noCore(core))} '`,
    packagePatternAwk,
    "  function internal(path) { return path == module || index(path, module \"/\") == 1 }",
    '  function relative(path) { return path == module ? "." : substr(path, length(module) + 2) }',
    "  function has_prefix(path, prefixes,    count, list, i) {",
    "    count = split(prefixes, list, \" \")",
    '    for (i = 1; i <= count; i++) if (path == list[i] || index(path, list[i] "/") == 1) return 1',
    "    return 0",
    "  }",
    "  NF > 0 && internal($1) {",
    "    dir = relative($1)",
    "    in_core = matches_any(dir, core)",
    "    if (in_core) core_seen = 1",
    '    rule_count = split(rules, rule_list, " ")',
    "    for (i = 2; i <= NF; i++) {",
    "      imported = $i",
    "      target = internal(imported) ? relative(imported) : \"\"",
    "      if (in_core) {",
    "        split(imported, first, \"/\")",
    "        if (index(first[1], \".\") == 0 && target == \"\") {",
    "          if (has_prefix(imported, denied)) { print dir \": core imports \" imported; violations++ }",
    "        } else if (target != \"\" ? !matches_any(target, core) : !has_prefix(imported, allowed)) {",
    "          print dir \": core imports \" imported; violations++",
    "        }",
    "      }",
    "      for (r = 1; r <= rule_count; r++) {",
    '        split(rule_list[r], sides, ">")',
    "        if (target != \"\" && matches_any(dir, sides[1]) && matches_any(target, sides[2])) {",
    '          print dir ": imports " imported " (forbidden by \\"" sides[1] " -> " sides[2] "\\")"; violations++',
    "        }",
    "      }",
    "    }",
    "  }",
    "  END {",
    '    if (core != "" && !core_seen) print no_core',
    '    if (violations > 0 && report) { printf "%d forbidden import(s) reported as debt (on_violation=report)\\n", violations; exit 0 }',
    '    if (violations > 0) { printf "%d forbidden import(s)\\n", violations > "/dev/stderr"; exit 1 }',
    "  }",
    "' || exit 1",
  );
}

/** awk functions that match a module-relative package directory against Go package patterns. */
const packagePatternAwk = [
  "  function normalize(pattern) {",
  '    sub(/^\\.\\//, "", pattern); sub(/\\/$/, "", pattern)',
  '    return pattern == "" ? "." : pattern',
  "  }",
  "  function matches(dir, pattern,    base) {",
  '    if (pattern == "./..." || pattern == "...") return 1',
  "    if (pattern ~ /\\/\\.\\.\\.$/) {",
  "      base = normalize(substr(pattern, 1, length(pattern) - 4))",
  '      return base == "." || dir == base || index(dir, base "/") == 1',
  "    }",
  "    return dir == normalize(pattern)",
  "  }",
  "  function matches_any(dir, patterns,    count, list, i) {",
  '    count = split(patterns, list, " ")',
  "    for (i = 1; i <= count; i++) if (matches(dir, list[i])) return 1",
  "    return 0",
  "  }",
  "  function package_dir(file) {",
  '    if (index(file, module "/") == 1) file = substr(file, length(module) + 2)',
  '    if (file !~ /\\//) return "."',
  '    sub(/\\/[^\\/]*$/, "", file)',
  "    return file",
  "  }",
].join("\n");

function script(...lines: string[]): FullCheck {
  return { kind: "script", body: lines.join("\n") };
}

function skipped(reason: string): FullCheck {
  return { kind: "skipped", reason };
}
