// slice.go
package p

type Box[T any] struct{ v T }

func NewBox[T any]() *Box[T] { return &Box[T]{} }

func NewIntBoxFunc() *Box[int] { return &Box[int]{} }

func (b *Box[T]) Value() T { return b.v }

var NewIntBox = NewBox[int]

var NewIntBoxAlias = NewIntBoxFunc
