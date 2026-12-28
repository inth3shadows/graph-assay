package main

import "fmt"

func run() string { return "package run" }

func param(run func() string) string { return run() }

func local() string {
	run := func() string { return "local run" }
	return run()
}

func main() {
	fmt.Println(param(func() string { return "argument" }), local(), run())
}
