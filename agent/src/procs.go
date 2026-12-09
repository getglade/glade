package main

import (
	"os"
	"os/exec"
	"os/signal"
	"sync"
	"syscall"
	"time"
)

// Procs starts children and reaps every child, ours or orphaned. As PID 1 the agent inherits
// orphans, so it reaps with wait4(-1) and hands the status of the children it started to whoever
// waits on them. Every child the agent starts must go through Start, never exec.Cmd.Wait.
type Procs struct {
	mu      sync.Mutex
	waiters map[int]chan syscall.WaitStatus
}

func NewProcs() *Procs {
	p := &Procs{waiters: map[int]chan syscall.WaitStatus{}}
	sig := make(chan os.Signal, 16)
	signal.Notify(sig, syscall.SIGCHLD)
	go func() {
		t := time.NewTicker(time.Second)
		defer t.Stop()
		for {
			select {
			case <-sig:
			case <-t.C:
			}
			p.reap()
		}
	}()
	return p
}

func (p *Procs) reap() {
	for {
		var ws syscall.WaitStatus
		pid, err := syscall.Wait4(-1, &ws, syscall.WNOHANG, nil)
		if err == syscall.EINTR {
			continue
		}
		if pid <= 0 || err != nil {
			return
		}
		p.mu.Lock()
		if ch, ok := p.waiters[pid]; ok {
			delete(p.waiters, pid)
			ch <- ws
		}
		p.mu.Unlock()
	}
}

func (p *Procs) Start(cmd *exec.Cmd) (<-chan syscall.WaitStatus, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	ch := make(chan syscall.WaitStatus, 1)
	p.waiters[cmd.Process.Pid] = ch
	return ch, nil
}

func exitCode(ws syscall.WaitStatus) int {
	if ws.Signaled() {
		return 128 + int(ws.Signal())
	}
	return ws.ExitStatus()
}
