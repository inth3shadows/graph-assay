// use.go
package p

type Holder struct {
	Items []*Item
	first *Item
	byKey map[string]*Item
}

func (h *Holder) rangeField() {
	for _, it := range h.Items {
		it.Label()
	}
}

func (h *Holder) localFromField() {
	f := h.first
	f.Label()
}

func rangeParam(items []*Item) {
	for _, it := range items {
		it.Label()
	}
}

func rangeMap(h *Holder) {
	for _, it := range h.byKey {
		it.Label()
	}
}

func rangeLocal() {
	items := []*Item{}
	for _, it := range items {
		it.Label()
	}
}

func indexParam(items []*Item) {
	items[0].Label()
}

func (h *Holder) all() []*Item { return h.Items }

func (h *Holder) rangeCall() {
	for _, it := range h.all() {
		it.Label()
	}
}
