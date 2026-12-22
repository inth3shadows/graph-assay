package main

import "app/web"

func hello(name string) string {
	return "hello " + name
}

func main() {
	h := web.HandlerFunc(hello)
	println(web.Serve(h, "ada"))
}
