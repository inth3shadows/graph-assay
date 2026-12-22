package main

import "app/num"

func main() {
	out := num.Map([]int{3, 40, 7}, func(n int) int { return num.Clamp(n, 0, 10) })
	println(len(out))
}
