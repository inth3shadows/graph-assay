package export

func Export(rows []string, emit func(string) int) int {
	n := 0
	for _, r := range rows {
		n += emit(r)
	}
	return n
}
