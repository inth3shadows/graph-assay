package route

type Group struct {
	routes []*Route
}

func (g *Group) Metadata(k, v string) *Group {
	for _, r := range g.routes {
		r.Metadata(k, v)
	}
	return g
}
