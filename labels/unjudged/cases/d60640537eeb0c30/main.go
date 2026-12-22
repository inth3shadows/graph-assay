package main

import "app/lease"

func work(id int) int {
	l := lease.Take(id)
	defer lease.Release(l)
	return l.ID * 2
}

func main() {
	work(21)
}
