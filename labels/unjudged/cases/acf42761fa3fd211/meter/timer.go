package meter

type Timer struct {
	Laps []int
}

func (t *Timer) Reset() {
	t.Laps = nil
}
