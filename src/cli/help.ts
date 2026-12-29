import type { Command } from "commander";

export function addDetailedHelp(root: Command, catalogCommand: Command): void {
  root.addHelpText("after", `
Interactive use:
  railguard [--cwd REPOSITORY] [--source LOCAL_CHECKOUT]
  With a TTY and no subcommand, opens the TUI and scans before enabling actions.

Machine-readable operation:
  Subcommands open no prompt, except init --repositories without languages in a terminal.
  Use --format json for one parseable result. init, sync and remove need --plan-only or --yes.
  connect changes only the Git settings of the checkouts, and --off undoes it.

Content source precedence:
  1. --source <path> for this invocation
  2. this local authoring checkout during development
  3. the content embedded in this railguard release

Component references:
  skill:NAME | verification-profile:NAME | git-gate:NAME | pack:NAME
Harness targets:
  codex | claude-code | opencode | cursor | vscode | gemini

Project content update:
  railguard sync --check|--plan-only|--yes reconciles skills, configurations, managed
  sections and hooks in the repository with the current content.
Engine update:
  The global command uses the version pinned in .railguard/bin/railguard except for
  update, self-update and versions.
  railguard update --check|--plan-only|--yes checks, previews or updates the repository pin.
  railguard self-update [--check] replaces the global command. Use --check to preview.
  railguard versions lists cached engines. railguard versions --remove VERSION... --yes
  deletes the selected versions. Keep the ones you need offline.
  Daily release notices go to stderr. CI or RAILGUARD_NO_UPDATE_CHECK=1 disables them.

Exit codes:
  0 ready/succeeded/no changes; 2 invalid input; 3 invalid scope; 4 readiness blocked;
  5 blocked/rejected; 6 changes available; 7 failed/rolled back/partial rollback;
  8 verification failed; 70 internal error; 130 cancelled.

Run railguard COMMAND --help for exact effects and examples.`);

  command(root, "status").addHelpText("after", commonReadHelp(`
Examples:
  railguard status --cwd . --format json
  railguard --source ../agent-railguard status --cwd . --format json

Effect: shows detected stacks, harnesses and recommended components, then reports managed
file drift and readiness. Exit codes: 0 ready, 4 readiness blocked, 5 inspection blocked.
No repository mutation is attempted.`));
  command(root, "init").addHelpText("after", mutationHelp(`
Component references use TYPE:NAME. Harness targets are codex, claude-code, opencode,
cursor, vscode and gemini. Set --harness on first use. Later runs keep the existing targets.
--set uses COMPONENT.INPUT=JSON_STRING_ARRAY.

Examples:
  railguard init --recommended --harness codex --plan-only --format json
  railguard init --add skill:testing --harness codex claude-code --yes
  railguard init --repositories go typescript --harness codex claude-code --yes

--repositories configures the repositories checked out below this one, each checked with
the profiles it has code for, and connects them. Run railguard connect after checking out
another one. Alone in a terminal, railguard init --repositories asks for everything else.

Effect: adds selections and harnesses, keeping existing settings unless changed by --set.
No prompt is opened; use --plan-only for Review or --yes for the exact approved plan.`));
  command(root, "connect").addHelpText("after", `
Examples:
  railguard connect
  railguard connect .work/case/payments
  railguard connect --off .work/case/payments

Effect: the commits and pushes of that checkout alone, or of this folder and every one below it, run the
Railguard of the nearest directory above configured with init --repositories. Its clone, other worktrees and other hooks keep
working as before. A repository with its own Railguard runs that one instead. Needs Git 2.54.
Exit codes: 0 connected, disconnected or already checked by its own; 2 not a checkout; 4 nothing will
check its commits.
Output: text.`);
  command(root, "remove").addHelpText("after", mutationHelp(`
Examples:
  railguard remove skill:testing --plan-only --format json
  railguard remove --all --yes --format json

Effect: removes direct selections and only managed materialization no longer required.
Choose exactly one of COMPONENT... or --all.`));
  command(root, "sync").addHelpText("after", commonReadHelp(`
Examples:
  railguard sync --check --format json
  railguard sync --plan-only --format json
  railguard sync --yes --format json
  railguard sync --repair --plan-only

Effect: loads current project content, resolves installed selections, then checks,
reviews or transactionally applies the resulting repository changes. Use --repair to
restore drifted managed files and sections. In a fresh clone, review --plan-only
before activating the declared Git hooks with --yes.`));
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
binary. Repositories keep the version they pin; railguard update --yes moves each one. Exit codes:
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
  command(root, "doctor").addHelpText("after", commonReadHelp(`
Examples:
  railguard doctor --cwd . --format json

Effect: diagnoses content, repository, materialization and the tools of the selected checks
without running a check or changing a file. A missing tool exits with 4.`));
  for (const stage of ["check", "verify"] as const) {
    command(root, stage).addHelpText("after", `
Examples:
  railguard ${stage} --changed
  railguard ${stage} --changed --staged
  railguard ${stage} --changed --base origin/release --format json
  railguard ${stage}

Effect: runs the ${stage === "check" ? "fast checks" : "checks of both stages"} of every selected verification profile.
${stage === "check" ? "The default is --changed." : "By default verify runs whole-repository checks and change checks."}
With --changed, compare the working tree with the default branch's merge-base.
Use --staged to read the index. The commit hook compares it with HEAD (--staged --base HEAD).
Keep the inputs of directly changed units clean. With other edits pending, workspace
tools use a temporary checkout of the index. Change checks include change-guard when selected.
Full verification needs the current .railguard/verify.sh when whole-repository checks
are selected. Run railguard sync --yes after changing the project configuration.

Exit codes: 0 passed; 2 invalid input; 4 a check could not run; 5 blocked; 8 a check failed.
Output: --format text|json (railguard/verification-report/v1).`);
  }
  catalogCommand.addHelpText("after", `
Reads the current verified project-content source. Use --source <path> globally to
inspect a local authoring checkout.

Examples:
  railguard catalog list --format json
  railguard catalog show skill:testing --format json`);
  command(catalogCommand, "list").addHelpText("after", commonReadHelp(`
Types: skill, verification-profile, git-gate, pack.

Examples:
  railguard catalog list --type skill --format json`));
  command(catalogCommand, "show").addHelpText("after", commonReadHelp(`
Examples:
  railguard catalog show skill:testing --format json

Effect: returns version, trust, applicability and declared relations for one component.`));
}

function command(parent: Command, name: string): Command {
  const child = parent.commands.find((candidate) => candidate.name() === name);
  if (child === undefined) throw new TypeError(`Missing CLI command: ${name}`);
  return child;
}

function commonReadHelp(body: string): string {
  return `${body}\n\nOutput: --format text|json. Global --cwd, --source and --plain apply.`;
}

function mutationHelp(body: string): string {
  return `${body}\n\nMutations run preflight before writing and rollback automatically on failure.\nGlobal --cwd, --source and --plain apply.`;
}
