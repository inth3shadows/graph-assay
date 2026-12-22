package db

type Conn struct {
	Addr string
}

func Connect(name string) *Conn {
	addr := name + ":5432"
	return dial(addr)
}

func dial(addr string) *Conn {
	return &Conn{Addr: addr}
}
