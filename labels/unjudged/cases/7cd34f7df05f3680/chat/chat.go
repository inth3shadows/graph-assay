package chat

var rooms = map[string]int{}

func Notify(room string, text string) int {
	rooms[room]++
	return rooms[room]
}
