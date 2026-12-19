import type { Command } from "commander";

export function addDetailedHelp(root: Command, catalogCommand: Command, mcpCommand: Command): void {
  root.addHelpText("after", `
Interactive use:
  railguard [--cwd REPOSITORY] [--source LOCAL_CHECKOUT]
  With a TTY and no subcommand, opens the TUI and scans before enabling actions.

Machine-readable operation:
  Every subcommand is non-interactive. Use --format json for one result or ndjson for
  ordered progress events plus the final result. Mutations require --plan-only or --yes;
  no prompt is opened and stdout remains parseable.

Content source precedence:
  1. --source <path> for this invocation
  2. this local authoring checkout during development
  3. the content embedded in this railguard release

Component references:
  skill:NAME | mcp:NAME | verification-profile:NAME | git-gate:NAME |
  agent-hook:NAME | pack:NAME | agent:NAME
Harness targets:
  codex | claude-code | opencode | cursor | vscode

Project content update:
  railguard sync --check|--plan-only|--yes reconciles skills, configurations, managed
  sections and hooks in the repository with the current content.
Engine update:
  Each configured repository pins its engine in .railguard/bin/railguard, and a global
  railguard runs every command but update and issue with that pinned version.
  railguard update --check|--plan-only|--yes
  moves the repository to the latest release; railguard self-update [--check] replaces the
  global command itself with it. railguard versions lists the engines cached on this machine and
  railguard versions --remove VERSION... --yes deletes the ones no repository needs. A notice on stderr reports a newer release, checked once a day in
  the background (disabled in CI or with RAILGUARD_NO_UPDATE_CHECK=1).

Reporting:
  railguard issue bug|improvement prints the guide and template for a GitHub issue that
  describes Railguard without any project, company or personal data; railguard issue
  --check DRAFT finds the data a machine can recognize before it is published.

Exit codes:
  0 ready/succeeded/no changes; 2 invalid input; 3 invalid scope; 4 readiness blocked;
  5 blocked/rejected; 6 changes available; 7 failed/rolled back/partial rollback;
  8 verification failed; 70 internal error; 130 cancelled.

Run railguard COMMAND --help for exact effects and examples.`);

  command(root, "scan").addHelpText("after", commonReadHelp(`
Examples:
  railguard scan --cwd . --format json
  railguard --source ../agent-railguard scan --cwd . --format ndjson

Effect: loads current project content, then observes the real repository.
No repository mutation is attempted.`));
  command(root, "status").addHelpText("after", commonReadHelp(`
Examples:
  railguard status --cwd . --format json

Effect: compares Desired, Lock and real managed artifacts against current content.
No repository mutation is attempted.`));
  command(root, "init").addHelpText("after", mutationHelp(`
Component references use TYPE:NAME. Harness targets are codex, claude-code, opencode,
cursor and vscode. --set uses COMPONENT.INPUT=JSON_STRING_ARRAY.

Examples:
  railguard init --recommended --harness codex --plan-only --format json
  railguard init --add skill:tdd mcp:context7 --harness codex claude-code --yes

Effect: initializes an uninitialized repository from direct selections plus dependencies.
No prompt is opened; use --plan-only for Review or --yes for the exact approved plan.`));
  command(root, "plan").addHelpText("after", commonReadHelp(`
Examples:
  railguard plan --add skill:tdd --harness codex --format json
  railguard plan --remove mcp:context7 --out /tmp/railguard-plan.json

Effect: creates a reviewable plan from current content and real repository state. --out
must be outside the target repository and never overwrites an existing file.`));
  command(root, "apply").addHelpText("after", mutationHelp(`
Examples:
  railguard apply --plan /tmp/railguard-plan.json --yes --cwd . --format json

Effect: reconstructs the exported plan, rejects stale inputs and applies it transactionally.`));
  command(root, "remove").addHelpText("after", mutationHelp(`
Examples:
  railguard remove skill:tdd --plan-only --format json
  railguard remove --all --yes --format json

Effect: removes direct selections and only managed materialization no longer required.
Choose exactly one of COMPONENT... or --all.`));
  command(root, "sync").addHelpText("after", commonReadHelp(`
Examples:
  railguard sync --check --format json
  railguard sync --plan-only --format json
  railguard sync --yes --format ndjson

Effect: loads current project content, resolves installed selections, then checks,
reviews or transactionally applies the resulting repository changes.`));
  command(root, "repair").addHelpText("after", mutationHelp(`
Examples:
  railguard repair --plan-only --format json
  railguard repair --yes --format ndjson

Effect: restores only drifted Railguard-owned files, blocks and managed sections.`));
  command(root, "update").addHelpText("after", `
Examples:
  railguard update --check
  railguard update --plan-only
  railguard update --yes
  railguard update --yes --to 0.1.0

Effect: the target release, downloaded and verified like the launcher does, runs sync; it
rewrites .railguard/bin/railguard with its version and applies the content it ships as one
reviewable change of the repository. Exit codes: 0 applied or already current; 2 invalid
input; 4 release unavailable; 6 a newer release exists (--check).
Output: --format text|json.`);
  command(root, "self-update").addHelpText("after", `
Examples:
  railguard self-update --check
  railguard self-update
  railguard self-update --to 0.1.0

Effect: runs the install script this binary ships for the target release, which verifies its
SHA-256 and, with an authenticated gh, its build provenance, then atomically replaces this
binary. Repositories keep the version they pin; railguard update moves each one. Exit codes:
0 updated or already current; 2 invalid input or not an installed binary; 4 release
unavailable; 6 a newer release exists (--check).
Output: text.`);
  command(root, "versions").addHelpText("after", `
Examples:
  railguard versions
  railguard versions --remove 0.1.1 0.1.10
  railguard versions --remove 0.1.1 0.1.10 --yes

Effect: lists the engines launchers cached in $XDG_CACHE_HOME/railguard (or ~/.cache/railguard),
marking the version this repository pins, the running one and the latest release. --remove
without --yes only reports what it would delete; a launcher downloads a removed version again
when a repository needs it. Exit codes: 0 listed or removed; 2 invalid input or a version that
is not cached; 6 removal available (without --yes).`);
  command(root, "issue").addHelpText("after", `
Examples:
  railguard issue bug
  railguard issue improvement
  railguard issue --check /tmp/issue.md

Effect: with a kind, prints the reporting guide, the GitHub issue template of that kind and
the Railguard version and platform. The issue must hold no company, project, person, path or
secret, and an agent publishes it only after a person approves the draft.
--check finds in a draft the repository's and the person's names known to Git, emails,
absolute paths, internal URLs, IP addresses, secrets and commits of the repository. It
cannot recognize every company or project name, so a person still reads the draft.
Nothing is sent anywhere.

Exit codes: 0 no finding; 2 invalid input or unreadable draft; 8 findings.`);
  command(root, "doctor").addHelpText("after", commonReadHelp(`
Examples:
  railguard doctor --cwd . --format json

Effect: diagnoses content, repository and materialization without mutation.`));
  for (const stage of ["check", "verify"] as const) {
    command(root, stage).addHelpText("after", `
Examples:
  railguard ${stage} --changed
  railguard ${stage} --changed --staged
  railguard ${stage} --changed --base origin/release --format json
  railguard ${stage}

Effect: runs the ${stage === "check" ? "fast checks" : "checks of both stages"} of every selected verification profile.
With --changed each check judges only what changed since the merge-base with the default
branch (or --base); a repository with commits but no resolvable base is blocked. --staged
narrows it to what is staged for the next commit, as the pre-commit hook runs it: unstaged
edits and untracked files are left out and file content comes from the index, while code tools
such as tests still run on the working tree. The commit-msg hook runs change-integrity on the same
staged change with --git-hook commit-msg --commit-message <file>, so a Railguard-Justify trailer
in the message of the commit that carries a change justifies it; the pre-commit hook leaves that
check to it.

Profiles such as change-guard only check changes. Run railguard ${stage} --changed for those
profiles. Railguard generates .railguard/verify.sh only for whole-repository steps and
runs those steps without --changed. A missing or stale required script blocks the run
until railguard sync --yes regenerates it. No repository mutation is attempted.

Exit codes: 0 passed; 2 invalid input; 4 a check could not run; 5 blocked; 8 a check failed.
Output: --format text|json (railguard/verification-report/v1).`);
  }
  command(root, "gate").addHelpText("after", `
Examples:
  railguard gate --pull-request 42 --base origin/main
  railguard gate --pull-request 42 --base "$BASE_SHA" --format json

Effect: judges the pull request's change with the checks whose findings a person may accept
(change-integrity, change-size and secret-exposure) and reads its reviews from GitHub with
GITHUB_TOKEN (the job needs pull-requests: read) or the gh login. A finding that a commit asked a
person to accept with a Railguard-Request trailer passes only when a configured approver
approved the pull request's head commit; the pull request's author, bots and approvals of an
earlier commit never count. A finding with no request, or no approval, fails. The checkout
must be the pull request's head with full history. Nothing is written to GitHub or to the repository.

Exit codes: 0 passed; 2 invalid input; 4 a check could not run; 5 blocked; 8 a finding is not accepted.
Output: --format text|json (railguard/verification-report/v1, with pull_request).`);
  catalogCommand.addHelpText("after", `
Reads the current verified project-content source. Use --source <path> globally to
inspect a local authoring checkout.

Examples:
  railguard catalog list --format json
  railguard catalog show skill:tdd --format json`);
  command(catalogCommand, "list").addHelpText("after", commonReadHelp(`
Types: skill, mcp, verification-profile, git-gate, agent-hook, pack, agent.

Examples:
  railguard catalog list --type skill --format json`));
  command(catalogCommand, "show").addHelpText("after", commonReadHelp(`
Examples:
  railguard catalog show mcp:context7 --format json

Effect: returns version, trust, applicability and declared relations for one component.`));
  mcpCommand.addHelpText("after", `
Authentication is user-scoped and owned by each harness. These commands never read or
persist OAuth credentials and never change project materialization.

Examples:
  railguard mcp status mcp:atlassian-rovo --harness codex --format json
  railguard mcp login mcp:atlassian-rovo --harness codex claude-code --yes --format ndjson
  railguard mcp logout mcp:atlassian-rovo --harness codex --yes --format json`);
  command(mcpCommand, "status").addHelpText("after", commonReadHelp(`
Examples:
  railguard mcp status mcp:atlassian-rovo --harness codex opencode --format json

Effect: checks the configured project MCP through each harness adapter. If the harness
does not expose a stable read-only status command, returns authentication-unknown with
an exact native action instead of inferring success from project state.`));
  command(mcpCommand, "login").addHelpText("after", commonReadHelp(`
Examples:
  railguard mcp login mcp:atlassian-rovo --harness codex --yes --format ndjson
  railguard mcp login mcp:atlassian-rovo --harness claude-code --format json

Effect: without --yes, reports what would be required. With --yes, runs only documented
native CLI activation where available (Codex, Claude Code, OpenCode and Cursor Agent when
installed). UI-owned flows remain action_required; Railguard never automates harness UI.`));
  command(mcpCommand, "logout").addHelpText("after", commonReadHelp(`
Examples:
  railguard mcp logout mcp:atlassian-rovo --harness codex opencode --yes --format json

Effect: invokes or describes explicit harness-native logout. It does not uninstall the
MCP, edit project files or claim that Atlassian organization consent was revoked.`));
}

function command(parent: Command, name: string): Command {
  const child = parent.commands.find((candidate) => candidate.name() === name);
  if (child === undefined) throw new TypeError(`Missing CLI command: ${name}`);
  return child;
}

function commonReadHelp(body: string): string {
  return `${body}\n\nOutput: --format text|json|ndjson. Global --cwd, --source and --plain apply.`;
}

function mutationHelp(body: string): string {
  return `${body}\n\nMutations run preflight before writing and rollback automatically on failure.\nGlobal --cwd, --source and --plain apply.`;
}
