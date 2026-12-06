package main

func run(a, b int) int { return a + b }

func apply(f any) {}

func use(run func(int, int) int) {
	apply(run)
}

func main() { use(nil) }
