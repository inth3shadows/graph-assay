package main

import "app/env"

type Config struct {
	Name string
	Port int
}

func load() *Config {
	return &Config{
		Name: env.HostName(),
		Port: 8080,
	}
}

func main() {
	println(load().Name)
}
