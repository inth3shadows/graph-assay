package main

type ID int

type U struct{}

func (u U) ID() int { return 1 }

type List[T any] []T

type H func(int) int

var table = []H{func(i int) int { return i }}

func Conv[T any](v any) T { return v.(T) }

func arg[T any](v T) T { return v }

func Map(xs []any, fn func(any) int) []int { return nil }

func calls() {
	_ = Conv[int](1)
	_ = arg[[]string](nil)
	_ = Conv[
		int,
	](1)
	_, _ = Conv[int](1), Conv[string](2)
}

func value(xs []any) {
	_ = Map(xs, Conv[int])
}

func parenthesised() {
	_ = (Conv[int])(1)
}

func indexed(i int) int {
	return table[i](1)
}

func indexedValue(i int) []H {
	return []H{table[i]}
}

func converts() {
	_ = ID(1)
}

func convertsPointer() {
	_ = (*ID)(nil)
}

func convertsGeneric(xs []int) {
	_ = List[int](xs)
}

func convertsCall(u U) ID {
	return ID(u.ID())
}

func asserts(v any) int {
	return v.(H)(1)
}

func main() {}

func declares() {
	var check func(ID) (int, error)
	_ = check
}
