package m

func module(name string) string { return "root " + name }

func Run() string { return module("x") }
