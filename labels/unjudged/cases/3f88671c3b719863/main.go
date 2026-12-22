package main

import "app/store"

func save(rows []string) int {
	f := store.OpenFile("rows")
	for _, r := range rows {
		f.Write(r)
	}
	f.Close()
	return f.Size()
}

func main() {
	save([]string{"a", "b"})
}
