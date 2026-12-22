package api

type Row struct {
	path, name string
	id         int
	methods    []string
}

func (r *Row) Name(n string) *Row {
	r.name = n
	return r
}

func (r *Row) Methods(ms ...string) *Row {
	r.methods = append(r.methods, ms...)
	return r
}
