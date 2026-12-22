package main

import "app/geo"

func main() {
	p := geo.Point{X: 3, Y: 4}
	println(p.Norm())
}
