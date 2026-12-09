package main

import (
	"sync"
)

var (
	testProcsOnce sync.Once
	testProcs     *Procs
)

// sharedProcs: one reaper per process, or reapers steal each other's children.
func sharedProcs() *Procs {
	testProcsOnce.Do(func() { testProcs = NewProcs() })
	return testProcs
}
