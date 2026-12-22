package export

var buffer []string

func ToBuffer(s string) int {
	buffer = append(buffer, s)
	return len(s)
}

func Discard(s string) int {
	return 0
}
