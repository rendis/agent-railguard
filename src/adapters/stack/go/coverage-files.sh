# Even with -coverpkg, Go omits packages no test binary links. Compare active
# files with either a full profile or the changed files already missing from it.
railguard_go_coverage_files() {
  module=$1
  scope=$2
  paths=$3
  shift 3
  listed=$(go list -e -f '{{range .GoFiles}}{{$.ImportPath}}/{{.}}{{"\n"}}{{end}}{{range .CgoFiles}}{{$.ImportPath}}/{{.}}{{"\n"}}{{end}}' "$@") || return 1
  missing=$(printf '%s\n' "$listed" | awk -v scope="$scope" '
    NR == FNR { sub(/:[0-9.,]+ [0-9]+ [0-9]+$/, ""); files[$0] = 1; next }
    NF && (scope == "changed" ? ($0 in files) : !($0 in files))
  ' "$paths" -) || return 1
  printf '%s\n' "$missing" | while IFS= read -r file; do
    case "$file" in "$module"/*) file=${file#"$module"/} ;; *) continue ;; esac
    # A declaration-only file legitimately has no coverage blocks.
    instrumented=$(go tool cover -mode=set "./$file") || exit 1
    # Use the counter table Go appends, never text in the original source.
    count=$(printf '%s\n' "$instrumented" | awk '$1 == "Count" && $2 ~ /^\[[0-9]+\]uint32$/ { n = $2 } END { print n }') || exit 1
    case "$count" in
      '[0]uint32') continue ;;
      '') echo "$file: cannot read Go coverage counters" >&2; exit 1 ;;
    esac
    if [ "$scope" = changed ]; then
      printf '%s\n' "$file"
    else
      echo "$file: not in the coverage profile. Include its package in test_packages." >&2
      exit 1
    fi
  done
}
