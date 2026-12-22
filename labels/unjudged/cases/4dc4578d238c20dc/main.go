package main

import "app/export"

func main() {
	rows := []string{"a", "b"}
	export.Export(rows, export.ToBuffer)
	export.Export(rows, export.Discard)
}
