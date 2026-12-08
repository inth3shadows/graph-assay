// w.go
package w

type Writer struct{ n int }

func (w *Writer) Flush() { w.n = 0 }

type Embeds struct {
	*Writer
}

type Named struct {
	Out *Writer
}

func ThroughEmbedded(e *Embeds) { e.Writer.Flush() }

func Promoted(e *Embeds) { e.Flush() }

func ThroughNamed(n *Named) { n.Out.Flush() }
