package gocomplittypes

type T struct{ n int }

type U struct{ t T }

func mkT() T { return T{n: 1} }

func tables() int {
	tests := []struct {
		name string
		want T
	}{
		{"a", T{n: 1}},
	}
	fns := []struct {
		fn func(
			a int,
			t T,
		) (T, error)
	}{}
	hs := map[string]func(
		t T,
	) error{}
	return len(tests) + len(fns) + len(hs)
}

func inline() int {
	a := []struct{ a T }{}
	b := struct{ f func(T) error }{}
	c := [](func() T){mkT}
	d := []struct{ f func() T }{{mkT}}
	e := []interface{ M() T }{}
	f := []chan<- func() T{}
	g := []<-chan func() T{}
	_, _, _, _, _, _, _ = a, b, c, d, e, f, g
	return 0
}

func structResult() struct{ a T } {
	return struct{ a T }{a: T{n: 2}}
}

func ifaceResult() interface{ M() T } {
	return nil
}

func send(ch chan func() T) {
	ch <- func() T { return T{n: 3} }
}

func local() int {
	type (
		fn func(
			a int,
		) error
		key struct {
			n int
		}
		val int
	)
	k := key{n: 1}
	_ = fn(nil)
	_ = val(0)
	return k.n
}

func controls(fns []func(T) bool, m map[T]bool, n int) int {
	for m[T(U{}.t)] {
		n++
	}
	if fns[0](T{n: 1}) {
		n++
	}
	switch fns[n](T(U{}.t)) {
	}
	var key = struct{ T }{}
	_ = [len("ab")]T{}
	return n + key.n
}
