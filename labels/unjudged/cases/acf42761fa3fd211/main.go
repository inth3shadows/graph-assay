package main

import "app/meter"

func main() {
	g := &meter.Gauge{Value: 9}
	g.Reset()
	println(g.Value)
}
