package doc

type List struct {
	Items []string
}

func (l *List) Replace(i int, s string) {
	l.Items[i] = s
}
