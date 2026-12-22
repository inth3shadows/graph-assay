package sql

import "strconv"

type Query struct {
	Text string
}

func From(table string) *Query {
	return &Query{Text: "from " + table}
}

func (q *Query) Where(cond string) *Query {
	q.Text += " where " + cond
	return q
}

func (q *Query) Limit(n int) *Query {
	q.Text += " limit " + strconv.Itoa(n)
	return q
}
