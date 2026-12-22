package main

import "app/route"

func main() {
	r := route.New("/users")
	r.Name("users").Method("GET")
	r.Metadata("auth", "none")
	println(len(r.Meta))
}
