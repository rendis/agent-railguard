# Cargo already knows the package name and inherited version. Avoid resolving
# dependencies (even offline) and selecting default-members instead of this unit.
railguard_cargo_package() {
  command -v python3 >/dev/null || { echo "Install Python 3 to read Cargo metadata" >&2; exit 127; }
  virtual= crate=
  metadata=$(cargo metadata --no-deps --format-version 1) || exit $?
  crate=$(printf '%s\n' "$metadata" | python3 -I -c '
import json
from pathlib import Path
import sys

data = json.load(sys.stdin)
unit = Path.cwd()
for package in data["packages"]:
    if Path(package["manifest_path"]) == unit / "Cargo.toml":
        print(package["name"] + "@" + package["version"])
        break
else:
    if unit != Path(data["workspace_root"]):
        sys.exit(f"Cargo found no package in {unit}")
') || exit $?
  if [ -z "$crate" ]; then
    virtual="A virtual manifest holds no crate of its own: its member crates are checked as units"
  fi
}

railguard_cargo_users() {
  cargo tree --workspace -i "$crate" --prefix none -e normal,build,dev
}
