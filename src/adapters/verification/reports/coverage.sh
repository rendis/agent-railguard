# Local and standalone verification share a reader. A change restricts only the
# line tally. Branches always use the production sources of the whole unit.
railguard_coverage() {
  command -v python3 >/dev/null || unavailable "Install Python 3 to read coverage reports"
  python3 -I - "$@" <<'PYTHON'
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import xml.etree.ElementTree as ET

report, args, *diff = sys.argv[1:]
scope = json.loads(args)
fmt, limits = scope["format"], scope["limits"]
unit = Path.cwd()
excluded = set(map(Path, scope["exclude"]))
changed = None
if diff:
    changed = {Path(name): set(rows) if rows is not None else None
               for name, rows in json.loads(Path(diff[0]).read_text(encoding="utf8"))}

def excluded_path(file):
    return excluded and (file in excluded or not excluded.isdisjoint(file.parents))

def sources():
    # A line-only incremental check already knows its source files from Git.
    if changed is not None and limits["branch"] is None:
        return set(changed)
    if not scope.get("sources"):
        return None
    matcher = re.compile(scope["sources"])
    listed = subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    files = set()
    for name in os.fsdecode(listed).split("\0"):
        if name and matcher.search(name):
            file = Path(name)
            if not excluded_path(file) and not file.is_symlink() and file.is_file():
                files.add(file)
    return files

eligible = sources()
measured = set()
lines = {}
branches = {}

def source_file(name):
    if str(name).startswith("file:"):
        from urllib.parse import urlparse
        from urllib.request import url2pathname
        name = url2pathname(urlparse(name).path)
    try:
        file = Path(os.path.abspath(name)).relative_to(unit)
    except ValueError:
        return None
    if excluded_path(file) or (eligible is not None and file not in eligible):
        return None
    measured.add(file)
    return file

def record(file, number, hits):
    if number < 1 or hits < 0:
        sys.exit("Invalid coverage line or hit count")
    if changed is not None and (file not in changed or (changed[file] is not None and number not in changed[file])):
        return
    key = (file, number)
    lines[key] = lines.get(key, False) or hits > 0

def unique(rows, key, value, field):
    if key in rows:
        raise ValueError(f"LCOV duplicate {field} in one source record: {key}")
    rows[key] = value

def read_lcov():
    file = None
    in_record = False
    with open(report, encoding="utf8") as trace:
        for raw in trace:
            row = raw.strip()
            if row.startswith("SF:"):
                if in_record or not row[3:]:
                    raise ValueError("Invalid LCOV source record")
                in_record = True
                file = source_file(row[3:])
                totals, data, arms = {}, {}, {}
            elif row == "end_of_record":
                if file is not None:
                    counts = {"LF": len(data), "LH": sum(data.values()),
                              "BRF": len(arms), "BRH": sum(arms.values())}
                    for name, total in totals.items():
                        if total != counts[name]:
                            raise ValueError(f"LCOV {name} count disagrees with records for {file}")
                in_record = False
                file = None
            elif file is not None and row.startswith("DA:"):
                number, hits, *_ = row[3:].split(",")
                number, hits = int(number), int(hits)
                unique(data, number, hits > 0, "DA")
                record(file, number, hits)
            elif file is not None and (row.startswith(("LF:", "LH:")) or
                                       (limits["branch"] is not None and row.startswith(("BRF:", "BRH:")))):
                name, value = row.split(":", 1)
                unique(totals, name, int(value), "counter")
            elif file is not None and limits["branch"] is not None and row.startswith("BRDA:"):
                number, block, arm, hits = row[5:].split(",")
                key = (file, int(number), block, arm)
                if int(number) < 1 or (hits != "-" and int(hits) < 0):
                    raise ValueError("Invalid LCOV branch record")
                covered = hits != "-" and int(hits) > 0
                unique(arms, key, covered, "BRDA")
                branches[key] = (int(covered or branches.get(key, (0, 1))[0]), 1)
    if in_record:
        raise ValueError("Truncated LCOV record")

def read_xml():
    root = ET.parse(report).getroot()
    if fmt == "jacoco" and root.tag == "report":
        for pkg in root.iter("package"):
            for item in pkg.findall("sourcefile"):
                file = source_file(Path(scope["source_root"]) / pkg.get("name", "") / item.attrib["name"])
                if file is None:
                    continue
                rows = item.findall("line")
                hit_lines = hit_branches = missed_branches = 0
                for line in rows:
                    number = int(line.attrib["nr"])
                    hits = int(line.attrib["ci"])
                    hit_lines += hits > 0
                    record(file, number, hits)
                    if limits["branch"] is not None:
                        covered = int(line.get("cb", "0"))
                        missed = int(line.get("mb", "0"))
                        hit_branches += covered
                        missed_branches += missed
                        branches[file, number] = (covered, covered + missed)
                # Source counters cover the entire file, even in changed mode.
                totals = {"LINE": (hit_lines, len(rows) - hit_lines)}
                if limits["branch"] is not None:
                    totals["BRANCH"] = (hit_branches, missed_branches)
                for counter in item.findall("counter"):
                    kind = counter.get("type")
                    if kind in totals and totals[kind] != (int(counter.attrib["covered"]), int(counter.attrib["missed"])):
                        raise ValueError(f"JaCoCo {kind} counter disagrees with line rows for {file}")
    elif fmt == "cobertura" and root.tag == "coverage":
        bases = [Path(base.text.strip()) for base in root.findall("sources/source") if base.text] or [unit]
        totals = {"lines-valid": 0, "lines-covered": 0}
        if limits["branch"] is not None:
            totals.update({"branches-valid": 0, "branches-covered": 0})
        for item in root.findall("packages/package/classes/class"):
            paths = [base / item.attrib["filename"] for base in bases]
            file = source_file(next((p for p in paths if p.exists()), paths[0]))
            # Root counters describe class rows before source filtering or merging repeated lines.
            for line in item.findall("lines/line"):
                hits = int(line.attrib["hits"])
                totals["lines-valid"] += 1
                totals["lines-covered"] += hits > 0
                number = int(line.attrib["number"])
                if file is not None:
                    record(file, number, hits)
                if limits["branch"] is not None and line.get("branch") == "true":
                    match = re.search(r"\((\d+)/(\d+)\)", line.get("condition-coverage", ""))
                    if not match:
                        sys.exit("Expected branch counts in condition-coverage")
                    covered, valid = map(int, match.groups())
                    totals["branches-valid"] += valid
                    totals["branches-covered"] += covered
                    if file is not None:
                        branches[file, number] = (covered, valid)
        for field, count in totals.items():
            if field in root.attrib and int(root.attrib[field]) != count:
                raise ValueError(f"Cobertura {field} count disagrees with class lines: expected {count}")
    else:
        sys.exit(f"Unexpected {fmt} report root: {root.tag}")

def percent(covered, total):
    return f"{covered * 100 / total:.1f}% ({covered}/{total})" if total else "n/a"

def judge(label, covered, total, minimum):
    if total:
        print(f"{label}: {covered}/{total} (minimum {minimum}%)")
    return covered * 100 >= total * minimum

def ranges(rows):
    start = end = rows[0]
    for row in rows[1:]:
        if row != end + 1:
            yield str(start) if start == end else f"{start}-{end}"
            start = row
        end = row
    yield str(start) if start == end else f"{start}-{end}"

try:
    read_lcov() if fmt == "lcov" else read_xml()
except (OSError, ValueError, KeyError, ET.ParseError) as error:
    sys.exit(f"Unreadable {fmt} coverage report: {error}")

missing = sorted(((eligible or set()) | set(changed or {})) - measured)
prefix = scope["prefix"]
roots = [Path(os.path.normpath(p[len(prefix):] if prefix and p.startswith(prefix) else p)) for p in scope["core"]]
for root in roots:
    if root.is_absolute() or ".." in root.parts or not root.exists():
        sys.exit(f"core_paths names no path in the unit: {root}")

if changed is None:
    if missing:
        sys.exit("Sources absent from the coverage report: " + ", ".join(file.as_posix() for file in missing))
    if not lines:
        sys.exit("No executable lines reported in the unit")
    for root in roots:
        if not any(file == root or root in file.parents for file, _ in lines):
            sys.exit(f"No executable lines reported for core path: {root}")

core_files = {file for file in measured if any(file == root or root in file.parents for root in roots)}
core = [hit for (file, _), hit in lines.items() if file in core_files]
core_hits, core_total = sum(core), len(core)
other_hits, other_total = sum(lines.values()) - core_hits, len(lines) - core_total
if changed is not None:
    print(f"Changed-line coverage: core {percent(core_hits, core_total)}, other {percent(other_hits, other_total)}")
    for file in missing:
        print(f"{file.as_posix()}: not in the coverage report; no test loads it, or the tool's coverage include leaves it out")
core_ok = judge("Core lines", core_hits, core_total, limits["core"])
other_ok = judge("Other lines", other_hits, other_total, limits["other"])
if missing or not core_ok or not other_ok:
    uncovered = {}
    for (file, number), hit in lines.items():
        if not hit:
            uncovered.setdefault(file, []).append(number)
    for file, rows in sorted(uncovered.items()):
        print(f"{file.as_posix()}: uncovered lines {', '.join(ranges(sorted(rows)))}")
    sys.exit(1)

if limits["branch"] is not None:
    if any(not 0 <= hit <= total for hit, total in branches.values()):
        sys.exit("Invalid branch counts")
    total = sum(n for _, n in branches.values())
    if not total:
        print("No branch data. Enable branch reporting or disable branch_min.", file=sys.stderr)
        sys.exit(4)
    if not judge("Branches", sum(hit for hit, _ in branches.values()), total, limits["branch"]):
        sys.exit(1)
PYTHON
}
