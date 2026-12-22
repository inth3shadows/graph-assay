package chunk

func Split(xs []int, n int) [][]int {
	var out [][]int
	for len(xs) > n {
		out = append(out, xs[:n])
		xs = xs[n:]
	}
	return append(out, xs)
}
