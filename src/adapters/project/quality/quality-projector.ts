import { planVerification } from "../../../domain/verification/plan.js";
import type {
  CatalogComponent,
  CatalogGitGateComponent,
  CatalogSnapshot,
  CatalogVerificationProfileComponent,
} from "../../../domain/catalog/model.js";
import { gitHookArguments } from "../../../domain/review/review-model.js";
import type { ExecutableProbe } from "../../../domain/harness/model.js";
import type { HarnessTargetId } from "../../../domain/shared/types.js";
import type { ArtifactIntent } from "../../../domain/planning/model.js";
import type {
  ProjectArtifactProjector,
  ProjectProjection,
  ProjectConfiguration,
  GitHookInventory,
} from "../../../domain/project/model.js";
import type { CheckProvider } from "../../../domain/verification/checks.js";
import {
  fullSteps,
  renderVerifyScript,
  verifyScriptPath,
} from "../../../domain/verification/verify-script.js";
import type { RepositoryAssessmentResult, RepositorySnapshot } from "../../../domain/repository/model.js";
import type { ReadyResolution } from "../../../domain/resolution/model.js";
import {
  ReadonlyBytes,
  compareDiagnostics,
  compareUtf8,
  relativePosixPath,
  harnessTargetId,
  semVer,
  type Diagnostic,
  type ComponentRef,
} from "../../../domain/shared/types.js";
import {
  projectProjectionTargetId,
  type ProjectedUnit,
} from "../../../domain/projection/model.js";
import { launcherBody, launcherPath, type EngineRelease } from "./launcher.js";

export class QualityProjector implements ProjectArtifactProjector {
  readonly #executableProbe: ExecutableProbe;
  readonly #gitHooks: GitHookInventory;
  readonly #engine: EngineRelease;
  readonly #checkProviders: readonly CheckProvider[];

  public constructor(
    executableProbe: ExecutableProbe,
    gitHooks: GitHookInventory,
    engine: EngineRelease,
    checkProviders: readonly CheckProvider[],
  ) {
    this.#executableProbe = executableProbe;
    this.#gitHooks = gitHooks;
    this.#engine = engine;
    this.#checkProviders = checkProviders;
  }

  public async project(
    resolution: ReadyResolution,
    catalog: CatalogSnapshot,
    snapshot: RepositorySnapshot,
    assessment: RepositoryAssessmentResult,
    _targets: readonly HarnessTargetId[],
    configuration: ProjectConfiguration,
  ): Promise<ProjectProjection> {
    const byRef = new Map(catalog.components.map((component) => [component.ref, component]));
    const components = resolution.components
      .map((resolved) => requireComponent(byRef, resolved.ref))
      .sort((left, right) => compareUtf8(left.ref, right.ref));
    const profiles = components.filter(
      (component): component is CatalogVerificationProfileComponent =>
        component.kind === "verification-profile",
    );
    const gates = components.filter(
      (component): component is CatalogGitGateComponent => component.kind === "git-gate",
    );
    // The repositories below bring the code, and each needs only the tools of its own languages.
    const below = configuration.state.scope === "repositories";
    // They keep running these hooks whatever the folder selects later, so it always has them.
    const hooks = gates.length > 0 || (below && components.length > 0);
    if (profiles.length === 0 && !hooks) {
      return emptyProjection();
    }

    const diagnostics: Diagnostic[] = [];
    const own = below ? [] : profiles;
    const executables = [...new Set(own.flatMap((profile) => profile.executables))].sort(compareUtf8);
    for (const executable of executables) {
      const executableProbe = await this.#executableProbe.probe(executable, []);
      diagnostics.push(...executableProbe.diagnostics);
      if (!executableProbe.detected) {
        diagnostics.push(
          readinessDiagnostic(
            "quality.executable.missing",
            executable,
          ),
        );
      }
    }
    if (hooks) {
      try {
        const hiddenHooks = await this.#gitHooks.executableDefaultHooks(snapshot.realRoot);
        if (hiddenHooks.length > 0) {
          diagnostics.push(existingGitHooksDiagnostic(hiddenHooks));
        }
      } catch (error) {
        diagnostics.push(gitHooksUnreadableDiagnostic(error));
      }
    }
    const intents: ArtifactIntent[] = [
      Object.freeze({
        kind: "file",
        owner: "railguard:launcher",
        scopeRoot: relativePosixPath(".railguard/bin"),
        path: relativePosixPath(launcherPath),
        bytes: new ReadonlyBytes(Buffer.from(launcherBody(this.#engine), "utf8")),
        mode: 0o755,
      }),
    ];
    const { selections, projects } = configuration.state;
    const inputs = new Map(selections.map(selection => [selection.ref, selection.inputs]));
    const plan = planVerification(own, assessment.projectUnits, inputs, below ? undefined : projects);
    const steps = fullSteps(plan, this.#checkProviders);
    const scriptSources = plan.diagnostics.length ? profiles.map(p => p.ref)
      : [...new Set(steps.filter(step => step.full.kind === "script").map(step => step.profile))];
    const verifyScript = renderVerifyScript(steps, plan.diagnostics, configuration.bytes);
    if (verifyScript !== null) {
      intents.push(
        Object.freeze({
          kind: "file",
          owner: "railguard:verify-script",
          scopeRoot: relativePosixPath(".railguard"),
          path: relativePosixPath(verifyScriptPath),
          bytes: new ReadonlyBytes(Buffer.from(verifyScript, "utf8")),
          mode: 0o755,
        }),
      );
    }
    // A connection names both files and outlives the branch it was made on, so one is never missing:
    // the hook that is turned off says so when it runs.
    for (const event of hooks ? hookEvents : []) {
      intents.push(
        Object.freeze({
          kind: "file",
          owner: `git-gates:${event}`,
          scopeRoot: relativePosixPath(".railguard/hooks"),
          path: relativePosixPath(`.railguard/hooks/${event}`),
          bytes: new ReadonlyBytes(
            Buffer.from(hookBody(event, gates.filter((gate) => gate.event === event)), "utf8"),
          ),
          mode: 0o755,
        }),
      );
    }
    if (hooks) {
      intents.push(
        Object.freeze({
          kind: "git-config",
          owner: "git-gates:activation",
          path: relativePosixPath(".git/config"),
          key: "core.hooksPath",
          value: ".railguard/hooks",
        }),
      );
    }
    const hookSources = Object.freeze((gates.length > 0 ? gates : components).map((component) => component.ref).sort(compareUtf8));
    intents.sort((left, right) => compareUtf8(left.path, right.path));
    diagnostics.sort(compareDiagnostics);
    const units = intents.map<ProjectedUnit>((intent) => {
      if (intent.kind === "git-config") {
        return Object.freeze({
          kind: "local-effect",
          ownershipId: "project.git-gates.activation",
          sources: hookSources,
          intent,
        });
      }
      if (intent.path === launcherPath) {
        return Object.freeze({
          kind: "artifact",
          ownershipId: "project.launcher",
          sources: Object.freeze([...new Set([...profiles.map(({ ref }) => ref), ...(hooks ? hookSources : [])])].sort(compareUtf8)),
          intent,
        });
      }
      if (intent.path === verifyScriptPath) {
        return Object.freeze({
          kind: "artifact",
          ownershipId: "project.verify-script",
          sources: Object.freeze(scriptSources),
          intent,
        });
      }
      const event = intent.path.slice(".railguard/hooks/".length);
      const sources = gates.filter((gate) => gate.event === event).map((gate) => gate.ref);
      return Object.freeze({
        kind: "artifact",
        ownershipId: `project.git-gate.${event}`,
        sources: sources.length > 0 ? Object.freeze(sources) : hookSources,
        intent,
      });
    });
    units.sort((left, right) => compareUtf8(left.ownershipId, right.ownershipId));
    return Object.freeze({
      identity: qualityIdentity(),
      units: Object.freeze(units),
      diagnostics: Object.freeze(diagnostics),
    });
  }
}

function emptyProjection(): ProjectProjection {
  return Object.freeze({
    identity: qualityIdentity(),
    units: Object.freeze([]),
    diagnostics: Object.freeze([]),
  });
}

function qualityIdentity() {
  return Object.freeze({
    target: projectProjectionTargetId,
    adapter: Object.freeze({ id: harnessTargetId("quality"), version: semVer("0.1.0") }),
    capabilities: Object.freeze([]),
  });
}

const hookEvents = ["pre-commit", "pre-push"] as const;

// Verification runs against this checkout. Refuse to attest a different commit or a dirty tree.
// Git supplies the previous destination object, even for pushes without a tracking branch.
const pushScope = [
  // Of the commits on standard input, or their ancestors, the one that leaves the fewest of HEAD out.
  'closest() {',
  `  own=$(awk 'NF { print "^" $1 } END { print "HEAD" }' | git rev-list --boundary --stdin) || return 1`,
  '  [ -n "$own" ] || { git rev-parse HEAD; return; }',
  `  printf '%s\\n' "$own" | awk '/^-/ { print substr($1, 2) }' | while read -r commit; do`,
  '    echo "$(git rev-list --count "$commit..HEAD") $commit"',
  `  done | awk 'NF == 2 && (found == "" || $1 + 0 < fewest) { fewest = $1 + 0; found = $2 } END { if (found == "") exit 1; print found }'`,
  '}',
  'if [ "$#" -gt 0 ]; then',
  '  base=',
  '  new=',
  '  targets=',
  '  while read -r local_ref oid remote_ref remote_oid; do',
  '    case "$oid" in *[!0]*) ;; *) continue ;; esac',
  '    commit=$(git rev-parse --verify "$oid^{commit}") || exit 1',
  '    head=$(git rev-parse --verify HEAD) || exit 1',
  '    if [ "$commit" != "$head" ]; then',
  '      echo "Railguard: check out $local_ref before pushing it. Only HEAD can be verified." >&2',
  '      exit 1',
  '    fi',
  '    targets="$targets $remote_ref"',
  '    case "$remote_oid" in *[!0]*) ;; *) new=$remote_oid; continue ;; esac',
  '    previous=$(git rev-parse --quiet --verify "$remote_oid^{commit}") || {',
  '      echo "Railguard: fetch $remote_ref before pushing. Its previous commit is unavailable." >&2',
  '      exit 1',
  '    }',
  '    if [ -n "$base" ] && [ "$base" != "$previous" ]; then',
  '      echo "Railguard: push refs with different previous commits separately." >&2',
  '      exit 1',
  '    fi',
  '    base=$previous',
  '  done',
  '  [ -n "$base$new" ] || exit 0',
  '  changes=$(git status --porcelain --untracked-files=normal --ignore-submodules=none) || exit 1',
  '  if [ -n "$changes" ]; then',
  '    echo "Railguard: commit or stash local changes before pushing so verification runs on HEAD." >&2',
  '    exit 1',
  '  fi',
  // Query the push URL because tracking refs survive remote URL changes.
  `  refs=$(git ls-remote --symref -- "$2" HEAD 'refs/heads/*' 2>/dev/null) || {`,
  '    echo "Railguard: cannot read the push destination. Check remote access before pushing." >&2',
  '    exit 1',
  '  }',
  `  tip=$(printf '%s\\n' "$refs" | awk '$2 == "HEAD" { print $1 }') || exit 1`,
  `  default=$(printf '%s\\n' "$refs" | awk '$1 == "ref:" && $3 == "HEAD" { print $2 }') || exit 1`,
  '  merged=',
  '  [ -z "$tip" ] || merged=$(git merge-base HEAD "$tip" 2>/dev/null) || merged=',
  '  if [ -z "$base" ]; then',
  '    if [ -n "$merged" ]; then',
  // Every branch of the destination was judged when it was pushed. A new one adds what none of them has,
  // so compare it with the closest: a branch cut from develop does not answer for what main lacks of it.
  `      known=$(printf '%s\\n' "$refs" | awk '$2 ~ /^refs\\/heads\\// { print $1 }' |`,
  `        git cat-file --batch-check='%(objectname) %(objecttype)' | awk '$2 == "commit" { print $1 }') || exit 1`,
  `      base=$(printf '%s\\n' "$known" | closest) || exit 1`,
  // A tip that is not here cannot be compared. The last fetch tells whether that would change the base.
  `      moved=$({ printf '%s\\n' "$refs"; git for-each-ref --format='%(objectname) refs/heads/%(refname:lstrip=3) here' "refs/remotes/$1/"; } |`,
  `        awk 'NF == 2 { tip[$2] = $1 } NF == 3 && $3 == "here" && ($2 in tip) && tip[$2] != $1 { print $1 }') || exit 1`,
  `      if [ -n "$moved" ] && [ "$(printf '%s\\n' "$known" "$moved" | closest)" != "$base" ]; then`,
  '        echo "Railguard: this branch starts from one that moved in the push destination. Run git fetch $1 before pushing." >&2',
  '        exit 1',
  '      fi',
  '    elif [ -n "$tip" ]; then',
  '      echo "Railguard: fetch the default branch history from the push destination before pushing." >&2',
  '      exit 1',
  // A missing HEAD can mean a dangling default branch. Only status 2 proves no refs were advertised.
  '    elif git ls-remote --exit-code --refs -- "$2" >/dev/null 2>&1; then',
  '      echo "Railguard: the push destination has refs but no HEAD. Please set the default branch to an existing branch before pushing." >&2',
  '      exit 1',
  '    elif [ "$?" -ne 2 ]; then',
  '      echo "Railguard: cannot confirm the push destination is empty. Check remote access before pushing." >&2',
  '      exit 1',
  '    else',
  '      base=$new',
  '    fi',
  '  fi',
  // What the default branch already has was judged there. Only a push to that branch is judged by all it
  // changes, also when it takes commits away.
  '  if [ "$base" != "$new" ] && [ -n "$tip" ] && [ -n "$default" ]; then',
  '    case "$targets " in',
  '      *" $default "*) ;;',
  '      *)',
  '        if [ -z "$merged" ]; then',
  '          echo "Railguard: this push is compared with its destination alone. Fetch the default branch to leave out what you merged from it." >&2',
  '        elif [ "$merged" = "$head" ] || git merge-base --is-ancestor "$base" "$merged"; then',
  '          base=$merged',
  '        elif ! git merge-base --is-ancestor "$merged" "$base"; then',
  // Neither holds the other: compare with both together. A conflict (status 1) leaves its markers in the
  // file, so what resolved it is judged. No ref points to this commit, so Git discards it in time.
  '          tree=$(git merge-tree --write-tree --allow-unrelated-histories --no-messages "$base" "$merged") || [ "$?" -eq 1 ] || {',
  '            echo "Railguard: cannot combine the destination with its default branch. Update Git and push again." >&2',
  '            exit 1',
  '          }',
  `          tree=$(printf '%s\\n' "$tree" | awk 'NR == 1') || exit 1`,
  '          base=$(git -c user.name=Railguard -c user.email=railguard@localhost commit-tree "$tree" \\',
  '            -p "$base" -p "$merged" -m "Destination and default branch") || exit 1',
  '        fi',
  '        ;;',
  '    esac',
  '  fi',
  '  set -- --base "$base"',
  'fi',
];

function hookBody(
  event: CatalogGitGateComponent["event"],
  gates: readonly CatalogGitGateComponent[],
): string {
  const off = gates.length === 0;
  const command = `${gitHookArguments(event, gates.map((gate) => gate.operation))}${off ? " --if-enabled" : ""}`;
  return [
    "#!/bin/sh",
    "# Managed by Railguard.",
    "set -u",
    'root=$(git rev-parse --show-toplevel) || exit 1',
    // A repository below can be connected to this file. Without a policy of its own it runs this
    // installation, which finds the policy above it.
    'home=$root',
    '[ -f "$root/.railguard/project.yaml" ] || home=$(cd "${0%/*}/../.." && pwd) || exit 1',
    'cd "$root" || exit 1',
    ...(event === "pre-push" && !off ? pushScope : []),
    `exec "$home"/${launcherPath} ${command}${event === "pre-push" && !off ? ' "$@"' : ""}`,
    "",
  ].join("\n");
}

function readinessDiagnostic(code: string, executable: string): Diagnostic {
  return Object.freeze({
    code,
    severity: "blocked",
    phase: "planning",
    subjects: Object.freeze([]),
    location: null,
    message: `The required ${executable} executable is unavailable.`,
    evidence: Object.freeze([executable]),
    impact: "The canonical verification contract cannot run after installation.",
    action: `Install ${executable} and prepare the plan again.`,
  });
}

function existingGitHooksDiagnostic(events: readonly string[]): Diagnostic {
  return Object.freeze({
    code: "quality.git-hooks.conflict",
    severity: "blocked",
    phase: "planning",
    subjects: Object.freeze([]),
    location: Object.freeze({ path: relativePosixPath(".git/hooks") }),
    message: "Activating the managed hook root would hide existing executable Git hooks.",
    evidence: Object.freeze([...events].sort(compareUtf8)),
    impact: "Existing local commit or push automation would stop running.",
    action: "Remove, migrate, or explicitly compose the existing hooks before planning again.",
  });
}

function gitHooksUnreadableDiagnostic(error: unknown): Diagnostic {
  return Object.freeze({
    code: "quality.git-hooks.unreadable",
    severity: "blocked",
    phase: "planning",
    subjects: Object.freeze([]),
    location: Object.freeze({ path: relativePosixPath(".git/hooks") }),
    message: "The existing Git hook surface could not be inspected.",
    evidence: Object.freeze([error instanceof Error ? error.message : String(error)]),
    impact: "Railguard cannot prove that activating a new hook root preserves local automation.",
    action: "Repair the local Git repository and prepare the plan again.",
  });
}

function requireComponent(
  byRef: ReadonlyMap<string, CatalogComponent>,
  ref: string,
): CatalogComponent {
  const component = byRef.get(ref);
  if (component === undefined) {
    throw new TypeError(`Resolution/catalog mismatch for component: ${ref}`);
  }
  return component;
}
