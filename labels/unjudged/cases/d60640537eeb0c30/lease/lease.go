package lease

type Lease struct {
	ID   int
	Held bool
}

func Take(id int) *Lease {
	return &Lease{ID: id, Held: true}
}

func Release(l *Lease) {
	l.Held = false
}
