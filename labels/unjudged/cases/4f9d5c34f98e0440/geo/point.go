package geo

type Point struct {
	X, Y int
}

func (p Point) Norm() int {
	return p.X*p.X + p.Y*p.Y
}
