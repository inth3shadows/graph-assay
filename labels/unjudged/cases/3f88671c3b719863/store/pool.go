package store

type Pool struct {
	files []*File
}

func (p *Pool) Close() {
	for _, f := range p.files {
		f.Close()
	}
}
