package view

import "strings"

var Render = drawTable

func drawTable(cols []string) string {
	return "| " + strings.Join(cols, " | ") + " |"
}

func drawList(rows []string) string {
	return strings.Join(rows, "\n")
}
