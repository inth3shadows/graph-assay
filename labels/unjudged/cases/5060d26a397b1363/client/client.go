package client

type Retry struct {
	Max int
}

type Client struct {
	Host  string
	Retry Retry
}

func New(host string, r Retry) *Client {
	return &Client{Host: host, Retry: r}
}

func DefaultRetry() Retry {
	return Retry{Max: 3}
}
