package main

import "app/disk"

var problems []string

func report(err error) {
	problems = append(problems, err.Error())
}

func sync(name string) {
	if err := disk.Flush(name); err != nil {
		report(err)
	}
}

func main() {
	sync("a")
	sync("")
	println(len(problems))
}
