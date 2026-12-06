// item.go
package p

type Item struct{ Name string }

func (i *Item) Label() string { return i.Name }

type Other struct{}

func (o *Other) Label() string { return "" }
