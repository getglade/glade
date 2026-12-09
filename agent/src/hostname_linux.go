//go:build linux

package main

import "syscall"

// setKernelHostname needs CAP_SYS_ADMIN in the leaf's UTS namespace: Docker's default
// capabilities leave it out, so there it fails with EPERM.
func setKernelHostname(name string) error {
	return syscall.Sethostname([]byte(name))
}
