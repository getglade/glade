package main

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"glade.dev/agent/src/protocol"
)

func writeHook(t *testing.T, name, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestHookPastItsTimeoutIsKilled(t *testing.T) {
	slow := writeHook(t, "slow", "echo started; sleep 30")
	r := runHook(sharedProcs(), slow, "stop", "leaf_1", 300*time.Millisecond)
	if r.OK || r.ExitCode != 124 {
		t.Fatalf("%+v", r)
	}
	if !strings.Contains(r.Output, "started") || !strings.Contains(r.Output, "timed out") {
		t.Fatalf("output: %q", r.Output)
	}
}

func TestHookOutputKeepsItsLast4KB(t *testing.T) {
	big := writeHook(t, "big", "i=0; while [ $i -lt 2000 ]; do echo line-$i; i=$((i+1)); done")
	r := runHook(sharedProcs(), big, "ready", "leaf_1", 10*time.Second)
	if !r.OK {
		t.Fatalf("%+v", r)
	}
	if len(r.Output) > hookOutputMax || !strings.Contains(r.Output, "line-1999") {
		t.Fatalf("output is %d bytes", len(r.Output))
	}
}

func imageAgent(dir string) *Agent {
	a := NewAgent(Paths{HooksDir: dir}, Env{Leaf: "leaf_1"}, Account{}, ImageConfig{}, sharedProcs())
	a.ctx = context.Background()
	return a
}

func writeExecutable(t *testing.T, path, body string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), mode); err != nil {
		t.Fatal(err)
	}
}

func sentHooks(a *Agent) []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	var names []string
	for _, m := range a.outbox {
		if r, ok := m.(*protocol.HookResult); ok {
			names = append(names, r.Hook)
		}
	}
	return names
}

func TestImageHooksRunInNameOrder(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "hooks.d")
	out := filepath.Join(root, "ran")
	record := `echo "$(basename "$0") $GLADE_PHASE $GLADE_LEAF token=${GLADE_TOKEN:-none} home=$HOME" >>` + out

	writeExecutable(t, filepath.Join(dir, "boot", "20-second"), record, 0o755)
	writeExecutable(t, filepath.Join(dir, "boot", "10-first"), record+"\nif read -r line; then echo stdin-open >>"+out+"; fi", 0o755)
	writeExecutable(t, filepath.Join(dir, "boot", ".hidden"), record, 0o755)
	writeExecutable(t, filepath.Join(dir, "boot", "05-not-executable"), record, 0o644)
	if err := os.MkdirAll(filepath.Join(dir, "boot", "01-folder"), 0o755); err != nil {
		t.Fatal(err)
	}

	tool := filepath.Join(root, "bin", "tool")
	writeExecutable(t, tool, record, 0o755)
	if err := os.Symlink(tool, filepath.Join(dir, "boot", "15-linked")); err != nil {
		t.Fatal(err)
	}

	a := imageAgent(dir)
	if !a.bootHooks() {
		t.Fatalf("boot failed: %+v", a.bootFailed)
	}

	want := []string{"10-first", "15-linked", "20-second"}
	if got := sentHooks(a); !slices.Equal(got, want) {
		t.Fatalf("hook results %v, want %v", got, want)
	}
	ran := readFile(t, out)
	wantRan := "10-first boot leaf_1 token=none home=/root\n" +
		"15-linked boot leaf_1 token=none home=/root\n" +
		"20-second boot leaf_1 token=none home=/root\n"
	if ran != wantRan {
		t.Fatalf("the hooks ran as:\n%s\nwant:\n%s", ran, wantRan)
	}
}

func TestAFailingBootHookStopsTheRest(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "hooks.d")
	marker := filepath.Join(root, "later-ran")
	writeExecutable(t, filepath.Join(dir, "boot", "10-mount"), "echo no disk; exit 3", 0o755)
	writeExecutable(t, filepath.Join(dir, "boot", "20-later"), "touch "+marker, 0o755)

	a := imageAgent(dir)
	if a.bootHooks() {
		t.Fatal("the boot went ahead")
	}
	failed := a.bootFailed
	if failed == nil || failed.Hook != "10-mount" || failed.ExitCode != 3 || !strings.Contains(failed.Output, "no disk") {
		t.Fatalf("boot.failed %+v", failed)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("a boot hook ran after one failed")
	}
}

func TestPrepareStopRunsEveryStopHookAndReportsAFailure(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "hooks.d")
	marker := filepath.Join(root, "later-ran")
	writeExecutable(t, filepath.Join(dir, "stop", "10-fails"), "exit 1", 0o755)
	writeExecutable(t, filepath.Join(dir, "stop", "20-later"), "touch "+marker, 0o755)

	a := imageAgent(dir)
	a.prepareStop("s1")
	if got := sentHooks(a); !slices.Equal(got, []string{"10-fails", "20-later"}) {
		t.Fatalf("hook results %v, want both stop hooks once each", got)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatal("a failed stop hook kept the next one from running")
	}
	done := sentPrepareStopDone(a)
	if done == nil || done.ID != "s1" || done.OK {
		t.Fatalf("prepareStop.done %+v, want id s1 and ok false", done)
	}
}

func sentPrepareStopDone(a *Agent) *protocol.PrepareStopDone {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, m := range a.outbox {
		if d, ok := m.(*protocol.PrepareStopDone); ok {
			return d
		}
	}
	return nil
}
