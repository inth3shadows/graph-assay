package main

import (
	"app/mail"
	"app/users"
)

func remind() int {
	n := 0
	for _, u := range users.Active() {
		n += mail.Notify(u)
	}
	return n
}

func main() {
	println(remind())
}
