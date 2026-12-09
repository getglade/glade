//go:build !linux

package main

import "syscall"

func dieWithParent(*syscall.SysProcAttr) {}
func lockSpawnThread() func()            { return func() {} }
