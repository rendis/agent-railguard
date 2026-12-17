# Status and next steps

Starting point for resuming the work. Decisions live in [decisions.md](decisions.md); the
guardrails, in [guardrails.md](guardrails.md).

## Status

- Current release: `v0.1.43`, with binaries for macOS, Linux, and Windows on arm64/x64 and
  `SHA256SUMS`, published by `release.yml` when a new `package.json` version reaches `main`. The `rendis/agent-railguard`
  repository is public: downloads work with `curl` or `wget`, the visual guide is published on
  GitHub Pages, and releases from `v0.1.14` on carry build provenance attestation.
- Each repository pins the engine version in its launcher `.railguard/bin/railguard`;
  `railguard update` changes it, `railguard self-update` updates the global command, and a daily
  notice reports new releases.
- Verification: `railguard check|verify [--changed]` with Go profiles and the language-agnostic
  profiles `change-guard` and `secret-guard` (Betterleaks pinned, no network).
- Hooks for Claude Code, Codex, and Cursor: a guard before each action (`action-guard`), feedback
  after each edit (`edit-feedback`), and end-of-turn, with a notice to the next session if the
  change was left unverified. Git gates with `core.hooksPath`.
- Railguard is local: CI runs `.railguard/verify.sh`, generated from `project.yaml`, and does not
  download the binary; the whole repository's rules have a single definition.
- Acceptance by pull request approval ([D-031](decisions.md)): an agent asks for a person's
  acceptance of a guard finding with a `Railguard-Request` trailer, the finding is `pending`
  locally, and the optional CI job `railguard gate --pull-request` passes it only when a
  configured approver (`approvers` input of `change-guard` and `secret-guard`) approves the pull
  request's head commit, or an earlier commit with the same findings. Test findings pass with an
  agent's `Railguard-Justify` reason by default ([D-035](decisions.md)). Not yet exercised on a real GitHub pull request; the engine's tests use a
  fake `gh`.
- Reports: `railguard report` (accepted findings and agent hook activity in the clone),
  `railguard issue bug|improvement`, and `railguard issue --check`.
- Native Windows (`x64` and `arm64`) with Git for Windows: engine, launcher, Git hooks, and
  `verify.sh` tested on Windows 11 ARM and covered by the CI's `windows` job
  (`scripts/verification/windows-smoke.sh`). The end-of-turn hooks and the harnesses' MCPs are not
  verified on Windows.

## Next steps

1. **Try the gate on a real pull request**: wire the workflow of
   [Railguard and CI](installation.md#the-acceptance-gate) in a repository whose pull requests come
   from a GitHub App, approve one as an approver, and confirm the check turns green on
   `pull_request_review`.
2. **Windows with real agents**: check in Claude Code, Codex, and Cursor which shell runs the
   agent hooks (end-of-turn, guard, edit, session start) and how they launch an MCP with `npx`.
   The Windows smoke test already covers those hooks invoked directly and secret scanning, on
   x64 in CI and on Windows 11 ARM64 with Git for Windows 2.55.
3. **Other stacks**: packages and check providers for TypeScript, Java, and Python.
4. **Decide with `railguard report` data** whether the new-dependency gate, `go mod tidy` and
   `go generate` with no diff, and `sensitive_paths` are needed.
