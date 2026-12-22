package disk

import "errors"

func Flush(name string) error {
	if name == "" {
		return errors.New("no name")
	}
	return nil
}
