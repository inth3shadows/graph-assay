// creator.go
package p

type Creator interface {
	Create(int) int
}

type Maker[T any] interface {
	Make(T) T
}

type Impl struct{}

func (Impl) Create(x int) int { return x }

func (Impl) Make(x int) int { return x }
