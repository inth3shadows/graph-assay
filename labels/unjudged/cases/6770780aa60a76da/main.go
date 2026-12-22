package main

import "app/db"

func main() {
	conn := db.Connect("primary")
	println(conn.Addr)
}
