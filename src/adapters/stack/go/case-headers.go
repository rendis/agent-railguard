// Command case-headers prints, for each LINE:COLUMN of a Go source file, the span of the body of
// the switch or select clause whose header holds it, from the header's colon to the clause's end
// as two LINE:COLUMN values, or "-" when no header holds it. Go's coverage profile starts the
// body's block inside that span: right after the colon up to Go 1.26, at the first statement
// from Go 1.27.
package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
)

type header struct {
	start, colon, end token.Pos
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
			headers = append(headers, header{clause.Case, clause.Colon, clause.End()})
		case *ast.CommClause:
			headers = append(headers, header{clause.Case, clause.Colon, clause.End()})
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
		colon, end := fset.Position(held.colon), fset.Position(held.end)
		fmt.Printf("%s %d:%d %d:%d\n", position, colon.Line, colon.Column, end.Line, end.Column)
	}
}
