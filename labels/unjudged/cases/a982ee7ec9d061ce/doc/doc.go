package doc

type Doc struct {
	Text string
}

func (d *Doc) Replace(s string) string {
	d.Text = s
	return d.Text
}
