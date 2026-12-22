package meter

type Gauge struct {
	Value int
}

func (g *Gauge) Reset() {
	g.Value = 0
}
