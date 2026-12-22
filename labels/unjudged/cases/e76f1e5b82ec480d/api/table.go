package api

type Table struct {
	Rows []*Row
}

func (t *Table) Handle(path string, id int) *Row {
	r := &Row{path: path, id: id}
	t.Rows = append(t.Rows, r)
	return r
}

func (t *Table) Methods() []string {
	var out []string
	for _, r := range t.Rows {
		out = append(out, r.methods...)
	}
	return out
}
