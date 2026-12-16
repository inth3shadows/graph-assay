package mw

import (
	"net/http"

	"example.com/demo/web"
)

func Handle(c *web.Context, req *http.Request) {
	req.Header.Set("X-Real-IP", "1")
}
