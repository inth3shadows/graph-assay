package main

import (
	"strings"

	"app/chunk"
)

func words(line string) int {
	parts := strings.Split(line, " ")
	return len(parts)
}

func main() {
	println(words("a b c"), len(chunk.Split([]int{1, 2, 3}, 2)))
}
