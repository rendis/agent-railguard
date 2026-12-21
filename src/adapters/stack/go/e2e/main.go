// Run the same tagged test suite locally and in a standalone verify script.
// stdout is the verdict and skipped tests. stderr carries the original test log.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

type pkg struct {
	Dir, ImportPath           string
	TestGoFiles, XTestGoFiles []string
}

// As in go test, a lowercase letter immediately after Test denotes a helper.
var testName = regexp.MustCompile("^Test($|[^\\p{Ll}])")

// Go runs TestMain(*T) as a test. Only TestMain(*M) is the suite entry
// point. As in cmd/go, allow both a qualified type and a dot import.
func suiteEntry(fn *ast.FuncDecl) bool {
	if fn.Name.Name != "TestMain" || fn.Type.Params.NumFields() != 1 || fn.Type.Results.NumFields() != 0 {
		return false
	}
	ptr, ok := fn.Type.Params.List[0].Type.(*ast.StarExpr)
	if !ok {
		return false
	}
	name := ptr.X
	if qualified, ok := name.(*ast.SelectorExpr); ok {
		name = qualified.Sel
	}
	id, ok := name.(*ast.Ident)
	return ok && id.Name == "M"
}

// go list has already applied the platform, build constraints and e2e tag.
// Only files that do not build without e2e may contribute a pass.
func (p pkg) tests(regular []string) []string {
	var names []string
	unit := map[string]bool{}
	for _, name := range append(p.TestGoFiles, p.XTestGoFiles...) {
		ordinary := slices.Contains(regular, name)
		// Only separate internal and external packages can declare the same test.
		if ordinary && (len(p.TestGoFiles) == 0 || len(p.XTestGoFiles) == 0) {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), filepath.Join(p.Dir, name), nil, parser.SkipObjectResolution)
		if err != nil {
			stop(1, err)
		}
		for _, d := range file.Decls {
			fn, ok := d.(*ast.FuncDecl)
			if !ok || fn.Recv != nil || !testName.MatchString(fn.Name.Name) || suiteEntry(fn) {
				continue
			}
			if ordinary {
				unit[fn.Name.Name] = true
			} else {
				names = append(names, fn.Name.Name)
			}
		}
	}
	for _, name := range names {
		if unit[name] {
			stop(1, fmt.Sprintf("Ambiguous end-to-end test in %s.\nRename %s in the unit or end-to-end suite so go test can distinguish them.", p.ImportPath, name))
		}
	}
	return names
}

type suite struct {
	passed  int
	skipped []string
}

var logLine = regexp.MustCompile(`^\s+.*\.go:\d+: (.*)`)

func (s *suite) run(path string, names []string) error {
	cmd := exec.Command("go", "test", "-json", "-count=1", "-tags=e2e", "-timeout=5m", "-run=^("+strings.Join(names, "|")+")$", path)
	cmd.Stderr = os.Stderr
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}

	// Go reports a parent as passing even when all its children skipped.
	// Keep parent names local to this package. Subtest names can contain '/'.
	parents := map[string]bool{}
	reasons := map[string]string{}
	var failure error
	events := json.NewDecoder(out)
	for {
		var e struct{ Action, Test, Output string }
		if err := events.Decode(&e); err != nil {
			if err == io.EOF {
				break
			}
			out.Close()
			cmd.Wait()
			return err
		}
		fmt.Fprint(os.Stderr, e.Output)
		if e.Test == "" {
			continue
		}
		switch e.Action {
		case "fail":
			// TestMain can discard the result of m.Run and exit successfully.
			if failure == nil {
				failure = fmt.Errorf("%s failed", e.Test)
			}
		case "run":
			for i, r := range e.Test {
				if r == '/' {
					parents[e.Test[:i]] = true
				}
			}
		case "output":
			if match := logLine.FindStringSubmatch(e.Output); match != nil {
				reasons[e.Test] = ": " + match[1]
			}
		case "pass":
			if !parents[e.Test] {
				s.passed++
			}
		case "skip":
			if !parents[e.Test] {
				s.skipped = append(s.skipped, path+" "+e.Test+": skipped"+reasons[e.Test])
			}
		}
	}
	if err := cmd.Wait(); err != nil {
		return err
	}
	return failure
}

func stop(code int, message any) {
	fmt.Println(message)
	os.Exit(code)
}

func list(patterns []string, flags ...string) []pkg {
	args := append([]string{"list", "-json=Dir,ImportPath,TestGoFiles,XTestGoFiles"}, flags...)
	cmd := exec.Command("go", append(args, patterns...)...)
	cmd.Stderr = os.Stderr
	data, err := cmd.Output()
	if err != nil {
		stop(4, "go list could not resolve the end-to-end packages")
	}
	var packages []pkg
	decoder := json.NewDecoder(bytes.NewReader(data))
	for decoder.More() {
		var p pkg
		if err := decoder.Decode(&p); err != nil {
			stop(4, err)
		}
		packages = append(packages, p)
	}
	return packages
}

func main() {
	patterns := os.Args[1:]
	// Ask Go for the same patterns twice so flags like -race apply to both builds.
	// A package selected only by -tags=e2e has no ordinary tests to subtract.
	regular := map[string][]string{}
	for _, p := range list(patterns, "-e", "-find", "-tags=") {
		regular[p.ImportPath] = append(p.TestGoFiles, p.XTestGoFiles...)
	}
	var results suite
	ran := false
	for _, p := range list(patterns, "-tags=e2e") {
		if names := p.tests(regular[p.ImportPath]); len(names) > 0 {
			ran = true
			if err := results.run(p.ImportPath, names); err != nil {
				stop(1, fmt.Sprintf("End-to-end suites failed in %s: %v", p.ImportPath, err))
			}
		}
	}

	where := strings.Join(patterns, " ")
	if len(patterns) > 3 {
		where = fmt.Sprintf("%d packages", len(patterns))
	}
	code := 0
	switch {
	case !ran:
		fmt.Println("No end-to-end test ran in", where)
		stop(1, "Add a test that builds only with the e2e tag, or deselect go-e2e.")
	case results.passed == 0 && len(results.skipped) == 0:
		fmt.Println("No end-to-end test ran in", where)
		stop(4, "Check whether TestMain skipped the suite because a prerequisite is missing.")
	case results.passed == 0:
		fmt.Printf("Every end-to-end test in %s was skipped\n", where)
		code = 4
	default:
		fmt.Printf("End-to-end suites passed for %s: %d test(s)", where, results.passed)
		if len(results.skipped) > 0 {
			fmt.Printf(", %d skipped", len(results.skipped))
		}
		fmt.Println()
	}
	slices.Sort(results.skipped)
	for _, skip := range results.skipped {
		fmt.Println(skip)
	}
	os.Exit(code)
}
