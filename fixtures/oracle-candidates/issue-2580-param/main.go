package main

func run(a, b int) int { return a + b }

func use(run func(string) string) string {
	return run("x")
}

func main() { use(nil) }
