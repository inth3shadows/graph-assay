package num

func Map(xs []int, f func(int) int) []int {
	out := make([]int, 0, len(xs))
	for _, x := range xs {
		out = append(out, f(x))
	}
	return out
}

func Clamp(n, lo, hi int) int {
	return min(max(n, lo), hi)
}
