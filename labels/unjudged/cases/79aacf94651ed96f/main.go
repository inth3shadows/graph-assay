package main

import "app/view"

func main() {
	out := view.Render([]string{"id", "name"})
	println(out)
}
