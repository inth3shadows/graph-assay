package mux

type Router struct {
	routes []*Route
}

type Route struct {
	host, path string
}

func NewRouter() *Router {
	return &Router{}
}

func (r *Router) NewRoute() *Route {
	route := &Route{}
	r.routes = append(r.routes, route)
	return route
}

func (r *Router) Host(h string) *Route {
	return r.NewRoute().Host(h)
}

func (r *Router) Path(p string) *Route {
	return r.NewRoute().Path(p)
}

func (r *Route) Host(h string) *Route {
	r.host = h
	return r
}

func (r *Route) Path(p string) *Route {
	r.path = p
	return r
}

func (r *Route) Pattern() string {
	return r.host + r.path
}
