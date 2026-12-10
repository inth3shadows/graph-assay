package main

func model(p string) string {
	f, err := openT(p)
	if err != nil {
		return ""
	}
	defer f.Close()
	return ""
}
