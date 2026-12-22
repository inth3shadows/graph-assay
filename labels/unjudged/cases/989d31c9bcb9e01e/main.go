package main

import "app/sql"

func main() {
	q := sql.From("users").
		Where("active").
		Limit(10)
	println(q.Text)
	println(sql.Throttle{Max: 5}.Limit(9))
}
