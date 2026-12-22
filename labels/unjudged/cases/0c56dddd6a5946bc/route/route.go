package route

type Route struct {
	path, name, method string
	Meta               map[string]string
}

func New(path string) *Route {
	return &Route{path: path, Meta: map[string]string{}}
}

func (r *Route) Name(n string) *Route {
	r.name = n
	return r
}

func (r *Route) Method(m string) *Route {
	r.method = m
	return r
}

func (r *Route) Metadata(k, v string) *Route {
	r.Meta[k] = v
	return r
}
