package sql

type Throttle struct {
	Max int
}

func (t Throttle) Limit(n int) int {
	return min(n, t.Max)
}
