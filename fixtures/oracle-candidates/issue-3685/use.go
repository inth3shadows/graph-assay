// use.go
package p

func viaInterface(c Creator) int { return c.Create(1) }

func viaTypeParam[C Creator](c C) int { return c.Create(1) }

func viaTypeParamVar[C Creator]() int {
	var c C
	return c.Create(1)
}

type Holder[T any, M Maker[T]] struct{ v T }

func (h *Holder[T, M]) viaReceiverTypeParam() T {
	var m M
	return m.Make(h.v)
}
