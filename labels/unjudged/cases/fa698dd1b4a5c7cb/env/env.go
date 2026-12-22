package env

var vars = map[string]string{"HOST": "node-7"}

func HostName() string {
	return vars["HOST"]
}
