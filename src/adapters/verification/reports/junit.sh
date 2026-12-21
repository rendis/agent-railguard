railguard_junit() {
  command -v python3 >/dev/null || unavailable "Install Python 3.8 or newer to read JUnit XML"
  python3 -I - "$1" <<'PYTHON'
from pathlib import Path
import sys
import xml.etree.ElementTree as ET

def describe(test, state, problem):
    name = (test.get("classname", "") + " " + test.get("name", "")).strip()
    reason = (problem.get("message") or problem.text or "").strip().partition("\n")[0]
    return f"{name}: {state}" + (f": {reason}" if reason else "")

if sys.version_info < (3, 8):
    sys.exit("Install Python 3.8 or newer to read JUnit XML")

path = Path(sys.argv[1])
files = sorted(path.glob("TEST-*.xml")) if path.is_dir() else [path]
if not files:
    sys.exit(f"No JUnit report at {path}")

failed, skipped = [], []

def inspect(suite):
    children = suite.findall("testsuite")
    cases = suite.findall("testcase")
    total = len(cases)
    before = len(skipped)
    direct_skips = 0
    for child in children:
        start = len(skipped)
        total += inspect(child)
        direct_skips += len(skipped) > start
    for test in cases:
        problem = next((node for node in test if node.tag in ("failure", "error")), None)
        skip = test.find("skipped")
        if problem is not None:
            failed.append(describe(test, "failed", problem))
        elif skip is not None:
            skipped.append(describe(test, "skipped", skip))
            direct_skips += 1

    # Node counts each child suite once, including once for any skips in it.
    # All supplied counters must agree with the same convention.
    expected = [dict(tests=total, skipped=len(skipped) - before, failures=0, errors=0)]
    if children and suite.tag == "testsuite":
        expected.append(dict(tests=len(cases) + len(children), skipped=direct_skips, failures=0, errors=0))
    for field in ("tests", "skipped", "failures", "errors"):
        value = suite.get(field)
        if value is None:
            continue
        try:
            count = int(value)
        except ValueError:
            sys.exit(f"Invalid JUnit {field} count: {value}")
        matches = [counts for counts in expected if counts[field] == count]
        if not matches:
            options = " or ".join(str(n) for n in sorted({counts[field] for counts in expected}))
            failed.append(f"JUnit reports {value} {field}, expected {options}")
            break
        expected = matches
    return total

def passing_cases(root, cases, skips):
    # Node 24 renders empty describe blocks as testcases and parent tests
    # as testsuites. Only count passes supported by both leaves and summary.
    fields = ("tests", "suites", "pass", "fail", "cancelled", "skipped", "todo")
    comments = (node.text.strip().partition(" ") for node in root if node.tag is ET.Comment)
    summary = {key: value for key, _, value in comments if key in fields}
    if not {"tests", "suites", "pass"} <= summary.keys():
        return cases - skips
    try:
        counts = [int(summary[field]) for field in fields]
    except (KeyError, ValueError):
        sys.exit("Invalid JUnit Node summary")
    tests, suites, passed, failures, cancelled, skipped_count, todo = counts
    # A parent test can skip itself after a child passed. It then appears
    # as a testsuite, without a skipped testcase of its own.
    parents = len(root.findall(".//testsuite"))
    if (min(counts) < 0 or failures or cancelled or tests != passed + skipped_count + todo
            or not -parents <= skips - skipped_count - todo <= suites
            or tests + suites != cases + parents):
        failed.append("JUnit Node summary reports failures or inconsistent counts")
    return min(cases - skips, passed)

passed = 0
for file in files:
    try:
        parser = ET.XMLParser(target=ET.TreeBuilder(insert_comments=True))
        root = ET.parse(file, parser).getroot()
    except (OSError, ET.ParseError) as error:
        sys.exit(f"Unreadable JUnit report {file}: {error}")
    if root.tag not in ("testsuites", "testsuite"):
        sys.exit(f"Unreadable JUnit report {file}: expected testsuites or testsuite")
    before = len(skipped)
    cases = inspect(root)
    passed += passing_cases(root, cases, len(skipped) - before)

if failed:
    print("End-to-end suites failed")
elif passed:
    print(f"End-to-end suites passed: {passed} test(s), {len(skipped)} skipped")
elif skipped:
    print("Every end-to-end test was skipped")
else:
    sys.exit("No end-to-end test ran. Add a service test or remove the unused E2E profile.")
for detail in failed + skipped:
    print(detail)
sys.exit(1 if failed else 0 if passed else 4)
PYTHON
}
