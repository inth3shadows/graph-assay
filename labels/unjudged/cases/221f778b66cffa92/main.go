package main

import "app/shape"

func main() {
	var s shape.Shape = shape.Rect{W: 3, H: 4}
	area := s.Area()
	println(area)
}
