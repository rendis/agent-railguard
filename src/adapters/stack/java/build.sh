# Called in the unit directory. The selected wrappers and reactor are shared by
# the catalog commands and project overrides, in both incremental and full runs.
railguard_java_build() {
  mvn=$1 gradle=$2 top=. mod= alone= amd=
  [ -z "$RAILGUARD_CHANGED" ] || amd=-amd
  [ -f pom.xml ] || return 0

  # Only literal aggregator declarations are candidates. Probing arbitrary
  # ancestor builds with Maven would execute their validate lifecycle.
  command -v python3 >/dev/null || { echo "Install Python 3.8 or newer to read Maven projects" >&2; exit 127; }
  reactor=$(python3 -I - "$3" <<'PYTHON'
from pathlib import Path
import os
import sys
import xml.etree.ElementTree as ET

if sys.version_info < (3, 8):
    sys.exit("Install Python 3.8 or newer to read Maven projects")

def project(directory):
    pom = directory / "pom.xml"
    try:
        return ET.parse(pom).getroot()
    except ET.ParseError as error:
        sys.exit(f"Cannot read {pom}: {error}")

def includes(directory, module):
    if not (directory / "pom.xml").is_file():
        return False
    root = project(directory)
    # Maven's -pl decides whether a profile actually contributes the module.
    for path in ("{*}modules/{*}module", "{*}subprojects/{*}subproject"):
        for entry in root.findall(path) + root.findall("{*}profiles/{*}profile/" + path):
            name = (entry.text or "").strip()
            if name and (directory / name).resolve() == module:
                return True
    return False

unit = top = Path.cwd()
repository = Path(sys.argv[1]).resolve()
directory = unit
for _ in unit.relative_to(repository).parts:
    directory = directory.parent
    if includes(directory, top):
        top = directory
if top == unit:
    parent = project(unit).findtext("{*}parent/{*}relativePath", "").strip()
    if parent:
        directory = (unit / parent).resolve()
        if directory.name == "pom.xml":
            directory = directory.parent
        if (directory == repository or repository in directory.parents) and includes(directory, unit):
            top = directory
if top != unit:
    module = os.path.relpath(unit, top)
    if "\n" in str(top) or "\n" in module or "," in module:
        sys.exit(f"Cannot select Maven module {module!r} from {top!r}")
    print(os.path.relpath(top, unit))
    print(module)
PYTHON
  ) || exit $?
  if [ -n "$reactor" ]; then
    {
      IFS= read -r top && IFS= read -r mod
    } <<REACTOR
$reactor
REACTOR
  elif [ -n "$amd" ]; then
    alone=-N
  fi
}

railguard_gradle_tests() {
  if [ -z "$RAILGUARD_CHANGED" ]; then
    "$gradle" -q test
    return
  fi
  plan=$("$gradle" -q buildDependents --dry-run --console=plain) || return $?
  printf '%s\n' "$plan" | tr -d '\r' | sed -n '/^:/s/:buildDependents SKIPPED$/:test/p' | (
    set --
    while IFS= read -r task; do set -- "$@" "$task"; done
    [ "$#" -gt 0 ] || { echo "Gradle's dry run listed no buildDependents tasks" >&2; exit 1; }
    "$gradle" -q "$@"
  )
}
