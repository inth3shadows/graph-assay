// a tuple assignment: x holds a value, g a func literal (round 8)
package gotuple

func Run() int {
	x, g := func() int { return 1 }(), func() int { return 2 }
	return x + g()
}
