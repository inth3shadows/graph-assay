package main

import "app/web"

func main() {
	s := web.NewServer()
	s.HandleFunc("/ping", func(w *web.Writer, r *web.Request) {
		route := web.CurrentRoute(r)
		w.Write("pong " + route)
	})
	s.Serve("/ping")
}
