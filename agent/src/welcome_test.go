package main

import (
	"context"
	"strings"
	"testing"
)

func TestAWelcomeTheAgentCantReadFailsTheBootWithTheReason(t *testing.T) {
	a := imageAgent(t.TempDir())
	a.receive(context.Background(), []byte(`{"t":"welcome","hostname":"box"}`+"\n"))

	failed := a.bootFailed
	if failed == nil || failed.Hook != "welcome" || failed.ExitCode != 1 {
		t.Fatalf("boot.failed %+v", failed)
	}
	if !strings.Contains(failed.Output, "glade-agent "+Version) || !strings.Contains(failed.Output, "required") {
		t.Fatalf("output %q doesn't say which agent or what was missing", failed.Output)
	}
	select {
	case <-a.welcomed:
		t.Fatal("the boot went ahead on a welcome the agent couldn't read")
	default:
	}
}

func TestOtherMessagesTheAgentCantReadLeaveTheBootAlone(t *testing.T) {
	a := imageAgent(t.TempDir())
	a.receive(context.Background(), []byte(`{"t":"ping"}`+"\n"))
	a.receive(context.Background(), []byte(`{"t":"from.the.future"}`+"\n"))
	a.receive(context.Background(), []byte(`not json`+"\n"))

	if a.bootFailed != nil {
		t.Fatalf("boot.failed %+v", a.bootFailed)
	}
}
