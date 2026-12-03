// tuple assignments: each name takes its own value; with one value on the right, every name takes it (rounds 8, 9)
package gotuple

func Run() int {
	x, g := func() int { return 1 }(), func() int { return 2 }
	return x + g()
}

func Run2() int {
	n, get := func() (int, func() int) { return 1, func() int { return 2 } }()
	f, y := func() int { return 3 }, func() int { return 4 }()
	var a, b = func() int { return 5 }, 6
	return n + get() + f() + y + a() + b
}
