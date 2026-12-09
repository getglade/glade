package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const hookOutputMax = 4096

type HookResult struct {
	Phase      string `json:"phase"`
	Hook       string `json:"hook"`
	OK         bool   `json:"ok"`
	ExitCode   int    `json:"exitCode"`
	Output     string `json:"output"`
	DurationMs int64  `json:"durationMs"`
}

func (a *Agent) hooks(phase string) []string {
	dir := filepath.Join(a.Paths.HooksDir, phase)
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range ents {
		if strings.HasPrefix(e.Name(), ".") {
			continue
		}
		p := filepath.Join(dir, e.Name())
		fi, err := os.Stat(p)
		if err != nil || !fi.Mode().IsRegular() || fi.Mode()&0o111 == 0 {
			continue
		}
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

func runHook(procs *Procs, path, phase, leaf string, timeout time.Duration) HookResult {
	res := HookResult{Phase: phase, Hook: filepath.Base(path)}
	start := time.Now()
	defer func() { res.DurationMs = time.Since(start).Milliseconds() }()

	r, w, err := os.Pipe()
	if err != nil {
		res.ExitCode, res.Output = -1, err.Error()
		return res
	}
	devnull, err := os.Open(os.DevNull)
	if err != nil {
		r.Close()
		w.Close()
		res.ExitCode, res.Output = -1, err.Error()
		return res
	}
	defer devnull.Close()
	cmd := exec.Command(path)
	cmd.Dir = "/"
	cmd.Env = []string{"GLADE_LEAF=" + leaf, "GLADE_PHASE=" + phase, "GLADE_HOOK_OUTPUT_MAX=" + strconv.Itoa(hookOutputMax), "PATH=" + defaultPATH, "HOME=/root"}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = devnull, w, w
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	done, err := procs.Start(cmd)
	w.Close()
	if err != nil {
		r.Close()
		res.ExitCode, res.Output = -1, err.Error()
		return res
	}
	pid := cmd.Process.Pid
	cmd.Process.Release()

	tail := &tailBuffer{max: hookOutputMax}
	readDone := make(chan struct{})
	go func() {
		io.Copy(tail, r)
		close(readDone)
	}()

	timedOut := false
	var ws syscall.WaitStatus
	select {
	case ws = <-done:
	case <-time.After(timeout):
		timedOut = true
		syscall.Kill(-pid, syscall.SIGKILL)
		ws = <-done
	}
	// A hook may leave a daemon behind holding the pipe (a FUSE mount, say). Don't wait for it.
	select {
	case <-readDone:
	case <-time.After(500 * time.Millisecond):
	}
	r.Close()

	res.ExitCode = exitCode(ws)
	res.Output = tail.String()
	if timedOut {
		res.ExitCode = 124
		res.Output = trimTail(res.Output+fmt.Sprintf("\n[glade-agent] timed out after %s", timeout), hookOutputMax)
	}
	res.OK = !timedOut && res.ExitCode == 0
	return res
}

type tailBuffer struct {
	mu  sync.Mutex
	max int
	b   []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.b = append(t.b, p...)
	if len(t.b) > t.max {
		t.b = append(t.b[:0:0], t.b[len(t.b)-t.max:]...)
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.ToValidUTF8(string(t.b), "")
}

func trimTail(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return strings.ToValidUTF8(s[len(s)-max:], "")
}
