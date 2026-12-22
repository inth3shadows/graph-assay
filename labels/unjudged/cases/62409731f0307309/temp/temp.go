package temp

type Celsius int

func (c Celsius) Hot() bool {
	return c > 30
}
