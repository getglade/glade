package main

import (
	"bufio"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"
)

func TestCPUMeterCountsReapedChildren(t *testing.T) {
	if runtime.GOOS != "linux" || os.Getuid() != 0 {
		t.Skip("needs Linux and root: scripts/test-linux.sh runs it (pnpm test:agent does)")
	}
	const uid = 1501

	// The kernel names a process after the file it ran, so this shell's /proc/<pid>/stat has
	// spaces and parentheses in its name field.
	dir, err := os.MkdirTemp("", "cpu-meter")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	shell := filepath.Join(dir, "my (odd) sh")
	if err := os.Symlink("/bin/sh", shell); err != nil {
		t.Fatal(err)
	}

	m := &CPUMeter{UID: uid}
	m.Sample()

	busy := `(i=0; while [ $i -lt 300000 ]; do i=$((i+1)); done); echo done; sleep 3`
	cmd := exec.Command(shell, "-c", busy)
	r, w, _ := os.Pipe()
	cmd.Stdout = w
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uid, Gid: uid}}
	done, err := sharedProcs().Start(cmd)
	w.Close()
	if err != nil {
		t.Fatal(err)
	}
	bufio.NewReader(r).ReadString('\n')

	got := m.Sample()
	<-done
	if got < 50 {
		t.Fatalf("cpuMs %d, want the busy child's time", got)
	}
	t.Logf("cpuMs for a reaped busy child: %d", got)
	if again := m.Sample(); again > 20 {
		t.Fatalf("counted again: %d", again)
	}
}
