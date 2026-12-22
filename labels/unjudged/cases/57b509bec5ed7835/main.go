package main

import "app/journal"

func logAll(lines []string) int {
	write := journal.Append
	n := 0
	for _, l := range lines {
		n += write(l)
	}
	return n
}

func main() {
	logAll([]string{"start", "stop"})
}
