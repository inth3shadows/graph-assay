package main

import "app/mux"

func main() {
	r := mux.NewRouter()
	route := r.Host("example.org").
		Path("/items/{id}")
	println(route.Pattern())
}
