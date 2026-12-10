package main

import "os"

func openT(p string) (*os.File, error) {
	return os.Open(p)
}
