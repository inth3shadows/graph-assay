package main

import "app/api"

func setup(t *api.Table) {
	t.Handle("/users", 1).
		Name("users").
		Methods("GET", "POST")
}

func main() {
	t := &api.Table{}
	setup(t)
	println(len(t.Rows))
}
