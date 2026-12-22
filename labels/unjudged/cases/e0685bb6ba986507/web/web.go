package web

type Request struct {
	Path string
}

type Writer struct {
	Body []string
}

func (w *Writer) Write(s string) {
	w.Body = append(w.Body, s)
}

type Server struct {
	routes map[string]func(*Writer, *Request)
}

func NewServer() *Server {
	return &Server{routes: map[string]func(*Writer, *Request){}}
}

func (s *Server) HandleFunc(p string, f func(*Writer, *Request)) {
	s.routes[p] = f
}

func (s *Server) Serve(p string) *Writer {
	w := &Writer{}
	s.routes[p](w, &Request{Path: p})
	return w
}

func CurrentRoute(r *Request) string {
	return "route:" + r.Path
}
