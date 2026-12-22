# Vulnerable dependencies, by osv-scanner. It exits 1 for a finding and 127 for its own errors,
# the status a shell gives a missing command, so a failed scan leaves with 2.
railguard_osv_files() {
  command -v osv-scanner >/dev/null || {
    echo "Install osv-scanner 2: https://google.github.io/osv-scanner/installation/" >&2
    exit 127
  }
  osv-scanner scan source --verbosity warn --allow-no-lockfiles "$@"
  status=$?
  [ "$status" -ne 127 ] || {
    echo "osv-scanner could not scan. It needs access to osv.dev and a lockfile it can read." >&2
    exit 2
  }
  return "$status"
}

# Scans the lockfiles nearest to the unit, up to the repository root, as a workspace keeps one
# for all its members. Lockfiles are named so that one Git ignores is not silently left out.
railguard_osv() {
  up=$1
  shift
  names=$* here=$PWD
  set --
  while :; do
    for name in $names; do
      [ ! -f "$here/$name" ] || set -- "$@" -L "$here/$name"
    done
    [ "$#" -eq 0 ] || break
    case "$up" in ../*) up=${up#../}; here=${here%/*} ;; *) break ;; esac
  done
  [ "$#" -gt 0 ] || skip "No lockfile from this unit up to the repository root"
  railguard_osv_files "$@"
}
