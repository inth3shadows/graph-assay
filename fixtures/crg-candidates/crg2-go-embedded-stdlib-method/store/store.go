package store

import (
	"sync"

	"example.com/demo/lock"
)

var _ = lock.Locker{}

type Store struct {
	sync.Mutex
}

func Save(s *Store) {
	s.Lock()
}
