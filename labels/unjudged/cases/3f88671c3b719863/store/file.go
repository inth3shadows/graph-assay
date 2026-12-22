package store

type base struct {
	open bool
}

func (b *base) Close() {
	b.open = false
}

type File struct {
	base
	name string
	rows []string
}

func OpenFile(name string) *File {
	return &File{base: base{open: true}, name: name}
}

func (f *File) Write(r string) {
	f.rows = append(f.rows, r)
}

func (f *File) Size() int {
	return len(f.rows)
}
