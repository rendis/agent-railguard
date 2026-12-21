// Check go list's package imports in CI, or just the imports declared in changed files locally.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/parser"
	"go/token"
	"log"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

type policy struct {
	Files, Root           string
	Core, Allowed, Denied []string
	Rules                 [][2]string
	Report                bool
}

type pkg struct {
	ImportPath     string
	Standard       bool
	Match, Imports []string
}

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

func hasPrefix(name string, prefixes ...string) bool {
	for _, prefix := range prefixes {
		if name == prefix || strings.HasPrefix(name, prefix+"/") {
			return true
		}
	}
	return false
}

func imports(file string) []string {
	tree, err := parser.ParseFile(token.NewFileSet(), file, nil, parser.ImportsOnly|parser.SkipObjectResolution)
	check(err)
	var names []string
	for _, spec := range tree.Imports {
		name, err := strconv.Unquote(spec.Path.Value)
		check(err)
		if !slices.Contains(names, name) {
			names = append(names, name)
		}
	}
	return names
}

type source struct {
	label, name string
	imports     []string
}

// go list ./... omits packages with only tagged sources. Overlay a package
// clause at both ends of each local import without touching the checkout.
// A separate file lists imports even for inactive files, without expanding
// the list into command-line arguments or forcing the host's build tags.
func changed(module string, config policy) ([]source, string) {
	var files []string
	data, err := os.ReadFile(config.Files)
	check(err)
	check(json.Unmarshal(data, &files))
	scratch := filepath.Dir(config.Files)
	stub := filepath.Join(scratch, "stub")
	check(os.WriteFile(stub, []byte("package probe\n"), 0600))
	replace := map[string]string{}
	var probe strings.Builder
	probe.WriteString("package probe\n")
	var sources []source
	for _, file := range files {
		deps := imports(file)
		sources = append(sources, source{path.Join(config.Root, file), path.Join(module, path.Dir(file)), deps})
		replace[path.Join(path.Dir(file), "railguard_probe.go")] = stub
		for _, dep := range deps {
			if len(config.Core) != 0 && dep != "C" {
				fmt.Fprintf(&probe, "import _ %q\n", dep)
			}
			if dep == module {
				replace["railguard_probe.go"] = stub
			} else if dir, ok := strings.CutPrefix(dep, module+"/"); ok && filepath.IsLocal(dir) {
				replace[path.Join(dir, "railguard_probe.go")] = stub
			}
		}
	}
	if len(config.Core) != 0 {
		file := filepath.Join(scratch, "imports.go")
		check(os.WriteFile(file, []byte(probe.String()), 0600))
		replace[".railguard-imports/imports.go"] = file
	}
	overlay := filepath.Join(scratch, "overlay")
	data, err = json.Marshal(map[string]any{"Replace": replace})
	check(err)
	check(os.WriteFile(overlay, data, 0600))
	return sources, overlay
}

func (config policy) allows(module, dep string, core, standard map[string]bool) bool {
	if standard[dep] {
		return !hasPrefix(dep, config.Denied...)
	}
	if hasPrefix(dep, module) {
		return core[dep]
	}
	return hasPrefix(dep, config.Allowed...)
}

func main() {
	log.SetFlags(0)
	module := os.Args[1]
	var config policy
	check(json.Unmarshal([]byte(os.Args[2]), &config))
	matches := map[string][]string{}
	core := map[string]bool{}
	standard := map[string]bool{"C": true} // cgo's pseudo-package is absent from go list.
	args := []string{"list", "-e", "-json=ImportPath,Match,Imports,Standard"}
	var sources []source
	if config.Files != "" {
		var overlay string
		sources, overlay = changed(module, config)
		args = append(args, "-overlay="+overlay)
		if len(config.Core) == 0 {
			args = append(args, "-find")
		}
	}
	if len(config.Core) > 0 {
		args = append(args, "-deps")
		if config.Files != "" {
			args = append(args, "./.railguard-imports")
		}
	}
	args = append(args, "./...")
	// Bare directories in existing policies are relative to the module.
	pattern := func(value string) string {
		local := strings.HasPrefix(value, "./")
		value = path.Clean(value)
		if value == "." || (!local && hasPrefix(value, module)) {
			return value
		}
		return "./" + value
	}
	for _, value := range config.Core {
		args = append(args, pattern(value))
	}
	for _, rule := range config.Rules {
		args = append(args, pattern(rule[0]), pattern(rule[1]))
	}
	cmd := exec.Command("go", args...)
	cmd.Stderr = os.Stderr
	output, err := cmd.Output()
	check(err)
	decoder := json.NewDecoder(bytes.NewReader(output))
	for decoder.More() {
		var p pkg
		check(decoder.Decode(&p))
		if p.Standard {
			standard[p.ImportPath] = true
			continue
		}
		if !hasPrefix(p.ImportPath, module) || !slices.Contains(p.Match, "./...") {
			continue
		}
		matches[p.ImportPath] = p.Match
		if slices.ContainsFunc(config.Core, func(value string) bool { return slices.Contains(p.Match, pattern(value)) }) {
			core[p.ImportPath] = true
		}
		if config.Files == "" {
			dir := strings.TrimPrefix(p.ImportPath, module+"/")
			if p.ImportPath == module {
				dir = "."
			}
			sources = append(sources, source{dir, p.ImportPath, p.Imports})
		}
	}
	var violations []string
	for _, src := range sources {
		if _, ok := matches[src.name]; !ok {
			log.Fatalf("go list did not resolve %s", src.label)
		}
		for _, dep := range src.imports {
			if core[src.name] && !config.allows(module, dep, core, standard) {
				violations = append(violations, src.label+": core imports "+dep)
			}
			for _, rule := range config.Rules {
				if slices.Contains(matches[src.name], pattern(rule[0])) && slices.Contains(matches[dep], pattern(rule[1])) {
					violations = append(violations, fmt.Sprintf("%s: imports %s (forbidden by \"%s -> %s\")", src.label, dep, rule[0], rule[1]))
				}
			}
		}
	}
	summary := "Dependency rules hold"
	if config.Files != "" {
		summary = fmt.Sprintf("Dependency rules hold for %d file(s)", len(sources))
		if len(sources) == 0 {
			summary = "No production Go file to judge"
		}
	}
	if len(violations) > 0 {
		summary = fmt.Sprintf("%d forbidden import(s)", len(violations))
		if config.Report {
			summary += " reported as debt (on_violation=report)"
		}
	}
	fmt.Println(summary)
	for _, message := range violations {
		fmt.Println(message)
	}
	if len(config.Core) > 0 && len(core) == 0 {
		fmt.Printf("No package matches core_packages %s: the core is not judged; point core_packages at the packages that will form it, with on_violation=report while they migrate\n", strings.Join(config.Core, " "))
	}
	if len(violations) > 0 && !config.Report {
		os.Exit(1)
	}
}
