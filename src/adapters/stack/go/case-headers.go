// Command case-headers prints, for each LINE:COLUMN of a Go source file, the LINE:COLUMN of the
// colon that ends the switch or select case header holding it, or "-" when no header holds it.
// Go's coverage profile starts the block of a case clause's body right after that colon.
package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
)

type header struct {
	start, colon token.Pos
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: case-headers FILE LINE:COLUMN...")
		os.Exit(2)
	}
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, os.Args[1], nil, parser.SkipObjectResolution)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	var headers []header
	ast.Inspect(file, func(node ast.Node) bool {
		switch clause := node.(type) {
		case *ast.CaseClause:
			headers = append(headers, header{clause.Case, clause.Colon})
		case *ast.CommClause:
			headers = append(headers, header{clause.Case, clause.Colon})
		}
		return true
	})
	source := fset.File(file.Pos())
	for _, position := range os.Args[2:] {
		var line, column int
		if _, err := fmt.Sscanf(position, "%d:%d", &line, &column); err != nil || line < 1 || line > source.LineCount() {
			fmt.Fprintf(os.Stderr, "invalid position %q\n", position)
			os.Exit(2)
		}
		at := source.LineStart(line) + token.Pos(column-1)
		// The innermost header wins: a case expression may hold a function literal with its own switch.
		var held *header
		for index := range headers {
			candidate := &headers[index]
			if candidate.start <= at && at < candidate.colon && (held == nil || candidate.start > held.start) {
				held = candidate
			}
		}
		if held == nil {
			fmt.Printf("%s -\n", position)
			continue
		}
		colon := fset.Position(held.colon)
		fmt.Printf("%s %d:%d\n", position, colon.Line, colon.Column)
	}
}
