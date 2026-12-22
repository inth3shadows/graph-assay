package shape

type Shape interface {
	Area() int
}

type Rect struct {
	W, H int
}

type Square struct {
	Side int
}

func (r Rect) Area() int {
	return r.W * r.H
}

func (s Square) Area() int {
	return s.Side * s.Side
}
