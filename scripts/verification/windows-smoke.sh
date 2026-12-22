#!/usr/bin/env bash
# End-to-end check of the Windows binary from Git Bash: install, init, the executable bit in the
# Git index, a clean status, the launcher download, both Git hooks, the pinned Betterleaks
# download, secret scanning and removal.
#   bash scripts/verification/windows-smoke.sh DIRECTORY_WITH_THE_RELEASE_ASSETS
set -euo pipefail
release="$(cd "$1" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export HOME="$work/home" RAILGUARD_NO_UPDATE_CHECK=1 GIT_CONFIG_NOSYSTEM=1
export RAILGUARD_DOWNLOAD_URL="file:///$(cygpath -m "$release")"
# Only the railguard this script installs may be found on PATH.
clean_path=
IFS=: read -r -a directories <<< "$PATH"
for directory in "${directories[@]}"; do
  [ -e "$directory/railguard.exe" ] || [ -e "$directory/railguard" ] || clean_path="$clean_path${clean_path:+:}$directory"
done
export RAILGUARD_INSTALL_DIR="$HOME/.local/bin" PATH="$HOME/.local/bin:$clean_path"
mkdir -p "$HOME"
git config --global user.email smoke@example.com
git config --global user.name smoke
git config --global init.defaultBranch main
fail() { echo "windows smoke: $*" >&2; exit 1; }
# Runs a step quietly and shows its output only when it fails.
quiet() { "$@" > "$work/step.log" 2>&1 || { cat "$work/step.log" >&2; return 1; }; }

quiet bash "$(dirname "$0")/../../install.sh" || fail "install.sh failed"
version="$(railguard --version)"

repository="$work/repository"
mkdir -p "$repository/internal/core" && cd "$repository"
git init -q
printf 'module example.com/smoke\n\ngo 1.24\n' > go.mod
printf 'package core\n\n// Sum adds two numbers.\nfunc Sum(a, b int) int { return a + b }\n' > internal/core/sum.go
printf 'package core\n\nimport "testing"\n\nfunc TestSum(t *testing.T) {\n\tif Sum(1, 2) != 3 {\n\t\tt.Fatal("sum")\n\t}\n}\n' > internal/core/sum_test.go
git add -A && git commit -qm init

quiet railguard init --add verification-profile:go-quality skill:testing \
  verification-profile:change-guard verification-profile:secret-guard \
  --harness claude-code codex cursor gemini --yes --plain || fail "init failed"
[ -f AGENTS.md ] && [ ! -e CLAUDE.md ] || fail "unexpected project instructions"
[ ! -e .railguard/hooks/commit-msg ] || fail "unexpected commit-msg hook"
for script in .railguard/bin/railguard .railguard/hooks/pre-commit .railguard/hooks/pre-push .railguard/verify.sh; do
  [ "$(git ls-files --stage -- "$script" | cut -d' ' -f1)" = 100755 ] || fail "$script is not executable in the Git index"
done
railguard status --plain 2>/dev/null | grep -q '^State: managed · clean' || fail "status is not clean"
railguard sync --check >/dev/null 2>&1 || fail "sync --check found changes after init"

rm -rf "$HOME/.local/bin/railguard.exe" "$HOME/.cache/railguard/$version"
[ "$(.railguard/bin/railguard --version 2>/dev/null)" = "$version" ] || fail "the launcher did not obtain $version"
[ -x "$HOME/.cache/railguard/$version/railguard.exe" ] || fail "the launcher did not cache railguard.exe"

quiet .railguard/bin/railguard check || fail "the full check failed"
# Windows stages executable scripts during init. The hook must reject a partial installation.
if git commit -qm "chore: partial setup" > "$work/partial.log" 2>&1; then fail "the commit hook accepted unstaged configuration"; fi
grep -q 'The project configuration differs from the index' "$work/partial.log" || { cat "$work/partial.log" >&2; fail "unexpected rejection of partial setup"; }
git add -A
quiet git commit -qm "chore: adopt railguard" || fail "the commit hook rejected a clean change"
printf 'package core\n\n// Twice doubles.\nfunc Twice(a int) int {   return a * 2 }\n' > internal/core/twice.go
git add internal/core/twice.go
if git commit -qm "feat: twice" >/dev/null 2>&1; then fail "the commit hook accepted unformatted Go"; fi
git reset -q --hard HEAD

# A change that bypasses pre-commit must still fail the full verification before push.
git init --bare -q "$work/remote.git"
quiet git push "$work/remote.git" main || fail "the push hook rejected a clean repository"
printf 'package core\n\nfunc Broken(\n' > internal/core/broken.go
git add internal/core/broken.go
git commit -qm "test: broken build" --no-verify
if git push "$work/remote.git" main > "$work/push.log" 2>&1; then fail "the push hook accepted broken Go"; fi
grep -q 'go-quality' "$work/push.log" || { cat "$work/push.log" >&2; fail "the push hook did not run Go checks"; }
git reset -q --hard HEAD~1

# A token assembled at run time, so no scanner flags this script.
printf 'package core\n\n// Token is a leaked credential.\nconst Token = "%s%s"\n' ghp_ A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8 > internal/core/token.go
git add internal/core/token.go
if git commit -qm "feat: token" > "$work/secret.log" 2>&1; then fail "the commit hook accepted a secret"; fi
grep -q 'secret(s) exposed by the change' "$work/secret.log" || { cat "$work/secret.log" >&2; fail "secret-guard did not report the token"; }
[ -n "$(find "$HOME/.cache/railguard/tools/betterleaks" -name betterleaks.exe 2>/dev/null)" ] \
  || fail "Betterleaks was not installed in the tool cache"
# A secret that skipped the hook still fails once it is only in a commit of the branch.
git checkout -q -b leaked
git commit -q --no-verify -m "feat: token"
git rm -q internal/core/token.go
.railguard/bin/railguard check --changed --plain > "$work/history.log" 2>&1 && fail "check passed with a secret in a commit"
grep -q 'github-pat in commit' "$work/history.log" || { cat "$work/history.log" >&2; fail "secret-guard did not find the committed token"; }
git checkout -q -f main && git branch -q -D leaked
git reset -q --hard HEAD

quiet .railguard/bin/railguard remove --all --yes || fail "remove failed"
[ ! -e .railguard ] || fail "remove left .railguard behind"
echo "windows smoke passed: railguard $version"
