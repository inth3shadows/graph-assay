package journal

var lines []string

func Append(line string) int {
	lines = append(lines, line)
	return len(line)
}
