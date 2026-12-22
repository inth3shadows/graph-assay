package mail

var sent []string

func Notify(user string) int {
	sent = append(sent, user)
	return 1
}
