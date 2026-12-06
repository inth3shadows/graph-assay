package main

func run(a, b int) int { return a + b }

func use() string {
	run := func(s string) string { return s }
	return run("x") // the local closure, not the package-level run
}

func main() { use() }
