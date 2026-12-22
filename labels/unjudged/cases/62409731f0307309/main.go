package main

import "app/temp"

func reading(raw int) temp.Celsius {
	c := temp.Celsius(raw)
	return c + 1
}

func main() {
	println(int(reading(20)))
}
