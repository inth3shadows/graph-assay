package meter

type Counter struct {
	N int
}

func (c *Counter) Reset() {
	c.N = 0
}
