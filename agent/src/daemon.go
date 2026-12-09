package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"glade.dev/agent/src/protocol"
)

func runDaemon(args []string) int {
	fs := flag.NewFlagSet("daemon", flag.ContinueOnError)
	p := DefaultPaths()
	envFile := fs.String("env-file", p.EnvFile, "KEY=value file with the AgentEnv")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	log.SetPrefix("glade-agent: ")
	log.SetFlags(log.LstdFlags | log.Lmsgprefix)
	if os.Getuid() != 0 {
		log.Printf("warning: not running as root; Rex will run as this user")
	}
	procs := NewProcs()
	// Launchers differ: some start processes under umask 0000.
	// Rex and the user's shells inherit ours.
	syscall.Umask(0o022)

	env, err := LoadEnv(*envFile)
	if err != nil {
		log.Printf("env: %v", err)
		return 1
	}
	img, err := LoadImageConfig(p.AgentJSON)
	if err != nil {
		log.Printf("%v", err)
		return 1
	}
	acct, err := EnsureAccount(img)
	if err != nil {
		log.Printf("user: %v", err)
		return 1
	}
	linkGlade(p.GladeLink)

	a := NewAgent(p, env, acct, img, procs)
	a.RexVersion = rexVersion(procs, p.RexBin)
	log.Printf("glade-agent %s: leaf %s, channel %s, user %s (uid %d), rex %s", Version, env.Leaf,
		env.Channel, acct.Name, acct.UID, a.RexVersion)

	ctx, cancel := context.WithCancel(context.Background())
	sig := make(chan os.Signal, 2)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	errc := make(chan error, 1)
	go func() { errc <- a.Run(ctx) }()
	select {
	case s := <-sig:
		log.Printf("%s: stopping", s)
		cancel()
		a.Shutdown(10 * time.Second)
		return 0
	case err := <-errc:
		cancel()
		if err != nil {
			log.Printf("%v", err)
			return 1
		}
		return 0
	}
}

func linkGlade(link string) {
	if _, err := os.Lstat(link); err == nil {
		return
	}
	self, err := os.Executable()
	if err != nil {
		return
	}
	os.MkdirAll(filepath.Dir(link), 0o755)
	if err := os.Symlink(self, link); err != nil {
		log.Printf("link %s: %v", link, err)
	}
}

func rexVersion(procs *Procs, bin string) string {
	r, w, err := os.Pipe()
	if err != nil {
		return "unknown"
	}
	cmd := exec.Command(bin, "version")
	cmd.Stdout = w
	cmd.Env = []string{"PATH=" + defaultPATH, "HOME=/tmp"}
	done, err := procs.Start(cmd)
	w.Close()
	if err != nil {
		r.Close()
		return "unknown"
	}
	cmd.Process.Release()
	line, _ := bufio.NewReader(io.LimitReader(r, 4096)).ReadString('\n')
	r.Close()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
	}
	f := strings.Fields(line)
	if len(f) >= 2 && f[0] == "rex" {
		return f[1]
	}
	return "unknown"
}

func runAttach(sock string) int {
	c, err := net.Dial("unix", sock)
	if err != nil {
		fmt.Fprintf(os.Stderr, "glade-agent attach: %v\n", err)
		return 1
	}
	done := make(chan struct{}, 2)
	go func() { io.Copy(c, os.Stdin); done <- struct{}{} }()
	go func() { io.Copy(os.Stdout, c); done <- struct{}{} }()
	<-done
	c.Close()
	return 0
}

func runCredentials(sock, name string, stdout, stderr io.Writer) int {
	req := &protocol.LocalCredentialsRequest{T: "credentials", Name: name}
	var reply protocol.LocalCredentialsReply
	if err := localRequest(sock, req, &reply, 90*time.Second); err != nil {
		fmt.Fprintf(stderr, "glade-agent credentials: %v\n", err)
		return 1
	}

	if !reply.OK {
		msg := "refused"
		if reply.Error != nil && *reply.Error != "" {
			msg = *reply.Error
		}
		fmt.Fprintf(stderr, "glade-agent credentials %s: %s\n", name, msg)
		return 1
	}

	value := json.RawMessage("null")
	if reply.Value != nil && len(*reply.Value) > 0 {
		value = *reply.Value
	}
	fmt.Fprintf(stdout, "%s\n", value)
	return 0
}

func localRequest(sock string, req any, reply any, timeout time.Duration) error {
	c, err := net.Dial("unix", sock)
	if err != nil {
		return err
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(timeout))
	b, _ := json.Marshal(req)
	if _, err := c.Write(append(b, '\n')); err != nil {
		return err
	}
	line, err := bufio.NewReader(c).ReadBytes('\n')
	if err != nil && len(line) == 0 {
		return fmt.Errorf("no reply: %w", err)
	}
	return json.Unmarshal(line, reply)
}
