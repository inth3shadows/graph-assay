package web

type Handler interface {
	Handle(string) string
}

type HandlerFunc func(string) string

func (f HandlerFunc) Handle(s string) string {
	return f(s)
}

func Serve(h Handler, s string) string {
	return h.Handle(s)
}
