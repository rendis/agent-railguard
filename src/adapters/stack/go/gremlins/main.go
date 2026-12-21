// The standalone verify script needs only Go to validate Gremlins' JSON.
package main

import (
	"encoding/json"
	"fmt"
	"os"
)

type report struct {
	Files []struct {
		Name      string `json:"file_name"`
		Mutations []struct {
			Line, Column int
			Status, Type string
		}
	}
}

func main() {
	survivors := 0
	for _, path := range os.Args[1:] {
		data, err := os.ReadFile(path)
		var r report
		if err != nil || json.Unmarshal(data, &r) != nil || r.Files == nil {
			invalid(path)
		}
		for _, f := range r.Files {
			if f.Name == "" || f.Mutations == nil {
				invalid(path)
			}
			for _, m := range f.Mutations {
				if m.Line < 1 || m.Column < 1 || m.Type == "" {
					invalid(path)
				}
				switch m.Status {
				case "LIVED", "NOT COVERED":
					survivors++
				case "RUNNABLE", "ERRORED", "FLAKY", "SKIPPED":
					fmt.Fprintf(os.Stderr, "%s:%d: no stable Gremlins verdict (%s)\n", f.Name, m.Line, m.Status)
					os.Exit(1)
				case "KILLED", "TIMED OUT", "NOT VIABLE", "RUN TIMED OUT":
				default:
					invalid(path)
				}
			}
		}
	}
	if survivors > 0 {
		fmt.Fprintf(os.Stderr, "%d mutant(s) survived or were not covered\n", survivors)
		os.Exit(1)
	}
}

func invalid(path string) {
	fmt.Fprintln(os.Stderr, "Unreadable Gremlins report:", path)
	os.Exit(1)
}
