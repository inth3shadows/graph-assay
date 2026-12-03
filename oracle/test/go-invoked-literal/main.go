// SPEC §1 nested-callable, Go: a local bound to a func literal is a nested callable; a local bound to
// the result of a func literal called on the spot (`h := func() T {...}()`) is a value, not one (round 7, C2).
package goiife

func Run() int {
	g := func() int { return 1 }
	h := func() func() int {
		return func() int { return 2 }
	}()
	k := func() func() interface{ M() int } { return func() interface{ M() int } { return nil } } ()
	_ = k()
	return g() + h()
}
