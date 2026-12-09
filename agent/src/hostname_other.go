//go:build !linux

package main

import "errors"

func setKernelHostname(name string) error {
	return errors.New("not supported on this system")
}
