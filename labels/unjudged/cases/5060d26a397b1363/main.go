package main

import "app/client"

func main() {
	c := client.New(
		"example.org",
		client.DefaultRetry(),
	)
	println(c.Host)
}
