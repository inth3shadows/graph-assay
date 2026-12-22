package main

import (
	"strings"

	"app/doc"
)

func escape(s string) string {
	return strings.NewReplacer("<", "&lt;", ">", "&gt;").
		Replace(s)
}

func main() {
	d := &doc.Doc{Text: "x"}
	d.Replace(escape("<b>"))
	println(d.Text)
}
