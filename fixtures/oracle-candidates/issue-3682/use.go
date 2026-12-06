// use.go
package p

func genericVar() int { return NewIntBox().Value() }

func funcVar() int { return NewIntBoxAlias().Value() }

func genericCall() int { return NewBox[int]().Value() }

func funcCall() int { return NewIntBoxFunc().Value() }

func genericVarLocal() int {
	b := NewIntBox()
	return b.Value()
}
