package repro

func helper(s string) int { return len(s) }

func run() (string, int) {
	return "é😀é😀", helper("b")
}
