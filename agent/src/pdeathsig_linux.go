//go:build linux

package main

import (
	"runtime"
	"syscall"
)

// dieWithParent makes the kernel SIGTERM the child when the agent dies, however it dies, so a
// crashed or killed agent never leaves a phantom Rex holding the leaf's socket. The signal fires
// when the spawning OS thread exits, so the caller keeps that thread with lockSpawnThread.
func dieWithParent(attr *syscall.SysProcAttr) { attr.Pdeathsig = syscall.SIGTERM }

func lockSpawnThread() func() {
	runtime.LockOSThread()
	return runtime.UnlockOSThread
}
