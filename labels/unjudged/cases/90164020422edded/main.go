package main

import "app/text"

type Post struct {
	Title string
	Path  string
}

func publish(title string) Post {
	path := text.Slug(title)
	return Post{Title: title, Path: "/" + path}
}

func main() {
	publish("Hello Go World")
}
