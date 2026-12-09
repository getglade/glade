package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"glade.dev/agent/src/protocol"
)

type Settings struct {
	ActivityInterval time.Duration
	HookTimeouts     map[string]time.Duration
}

// A control connection that carries nothing for this long is dropped: the gateway pings well inside it.
const controlSilence = 90 * time.Second

var defaultHookTimeouts = map[string]time.Duration{
	"boot": 5 * time.Minute, "ready": time.Minute, "stop": time.Minute,
}

type Agent struct {
	Paths      Paths
	Env        Env
	Acct       Account
	Image      ImageConfig
	Procs      *Procs
	RexVersion string

	ctx context.Context

	mu          sync.Mutex
	ctrl        *ctrlConn
	outbox      []any
	settings    Settings
	welcomed    chan struct{}
	welcomeOnce sync.Once
	settingsCh  chan struct{}
	ready       bool
	bootFailed  *protocol.BootFailed
	pending     map[string]chan any
	rexPid      int
	rexDone     chan struct{}
	startPid    int

	streamBytes atomic.Int64
	hookMu      sync.Mutex
	readyOnce   sync.Once

	hostMu            sync.Mutex
	requestedHostname string
	sethostname       func(string) error
}

func NewAgent(p Paths, env Env, acct Account, img ImageConfig, procs *Procs) *Agent {
	return &Agent{
		Paths: p, Env: env, Acct: acct, Image: img, Procs: procs,
		welcomed:    make(chan struct{}),
		settingsCh:  make(chan struct{}),
		pending:     map[string]chan any{},
		sethostname: setKernelHostname,
		settings: Settings{
			ActivityInterval: 15 * time.Second,
			HookTimeouts:     defaultHookTimeouts,
		},
	}
}

func (a *Agent) Run(ctx context.Context) error {
	a.ctx = ctx
	if err := a.prepareDirs(); err != nil {
		return err
	}
	agentLn, err := listenUnix(a.Paths.AgentSock, 0o600)
	if err != nil {
		return err
	}
	cliLn, err := listenUnix(a.Paths.CLISock, 0o666)
	if err != nil {
		agentLn.Close()
		return err
	}
	go func() { <-ctx.Done(); agentLn.Close(); cliLn.Close() }()
	go a.serveLocal(agentLn, a.handleAgentConn)
	go a.serveLocal(cliLn, a.handleCLIConn)
	if a.Env.Channel == "dial-home" {
		go a.dialHomeLoop(ctx)
	}
	go a.boot(ctx)
	go a.activityLoop(ctx)
	<-ctx.Done()
	return nil
}

func (a *Agent) prepareDirs() error {
	if err := os.MkdirAll(a.Paths.RunDir, 0o755); err != nil {
		return err
	}
	sockDir := filepath.Dir(a.Env.RexSocket)
	if sockDir == filepath.Clean(a.Paths.RunDir) {
		if err := os.Chown(a.Paths.RunDir, 0, a.Acct.GID); err != nil {
			return err
		}
		if err := os.Chmod(a.Paths.RunDir, 0o775|os.ModeSticky); err != nil {
			return err
		}
	} else if _, err := os.Stat(sockDir); errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(sockDir, 0o755); err != nil {
			return err
		}
		if err := os.Chown(sockDir, a.Acct.UID, a.Acct.GID); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(filepath.Dir(a.Paths.RexState), 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(a.Paths.RexState, 0o700); err != nil {
		return err
	}
	return os.Chown(a.Paths.RexState, a.Acct.UID, a.Acct.GID)
}

type ctrlConn struct {
	conn net.Conn
	r    *bufio.Reader
	wmu  sync.Mutex
	last atomic.Int64
	once sync.Once
}

func newCtrlConn(conn net.Conn, r *bufio.Reader) *ctrlConn {
	if r == nil {
		r = bufio.NewReader(conn)
	}
	c := &ctrlConn{conn: conn, r: r}
	c.last.Store(time.Now().UnixNano())
	return c
}

func (c *ctrlConn) write(m any) error {
	b, err := protocol.EncodeAgentMessage(m)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	c.wmu.Lock()
	defer c.wmu.Unlock()
	c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_, err = c.conn.Write(b)
	return err
}

func (c *ctrlConn) Close() { c.once.Do(func() { c.conn.Close() }) }

func queueable(m any) bool {
	switch m.(type) {
	case *protocol.Activity, *protocol.Pong, *protocol.Hello:
		return false
	}
	return true
}

func (a *Agent) send(m any) {
	if _, err := protocol.EncodeAgentMessage(m); err != nil {
		log.Printf("control: not sending %v", err)
		return
	}

	a.mu.Lock()
	c := a.ctrl
	if c == nil {
		a.enqueue(m)
		a.mu.Unlock()
		return
	}
	a.mu.Unlock()
	if err := c.write(m); err != nil {
		log.Printf("control write: %v", err)
		c.Close()
		a.mu.Lock()
		a.enqueue(m)
		a.mu.Unlock()
	}
}

func (a *Agent) enqueue(m any) {
	if queueable(m) && len(a.outbox) < 512 {
		a.outbox = append(a.outbox, m)
	}
}

func (a *Agent) connected() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.ctrl != nil
}

func (a *Agent) hello() *protocol.Hello {
	state := protocol.HelloStateBooting
	if a.ready {
		state = protocol.HelloStateReady
	}

	return &protocol.Hello{
		T:         "hello",
		Protocol:  Protocol,
		Agent:     Version,
		Rex:       a.RexVersion,
		Leaf:      a.Env.Leaf,
		RexSocket: a.Env.RexSocket,
		State:     state,
	}
}

func (a *Agent) attachControl(c *ctrlConn) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if old := a.ctrl; old != nil {
		old.Close()
	}
	a.ctrl = c
	fail := func(err error) error {
		a.ctrl = nil
		c.Close()
		return err
	}
	if err := c.write(a.hello()); err != nil {
		return fail(err)
	}
	queued := a.outbox
	a.outbox = nil
	for i, m := range queued {
		if _, isBootFailed := m.(*protocol.BootFailed); isBootFailed {
			continue
		}
		if err := c.write(m); err != nil {
			a.outbox = append(a.outbox, queued[i:]...)
			return fail(err)
		}
	}
	if a.bootFailed != nil {
		if err := c.write(a.bootFailed); err != nil {
			return fail(err)
		}
	}
	return nil
}

func (a *Agent) serveControl(ctx context.Context, c *ctrlConn) {
	if err := a.attachControl(c); err != nil {
		log.Printf("control: hello: %v", err)
		return
	}
	log.Printf("control connected")
	done := make(chan struct{})
	defer close(done)
	go func() {
		t := time.NewTicker(controlSilence / 18)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				c.Close()
				return
			case <-t.C:
				if time.Since(time.Unix(0, c.last.Load())) > controlSilence {
					log.Printf("control: silent for %s, dropping", controlSilence)
					c.Close()
					return
				}
			}
		}
	}()
	for {
		line, err := c.r.ReadBytes('\n')
		if len(line) > 0 {
			c.last.Store(time.Now().UnixNano())
			a.receive(ctx, line)
		}
		if err != nil {
			break
		}
	}
	a.mu.Lock()
	if a.ctrl == c {
		a.ctrl = nil
	}
	a.mu.Unlock()
	c.Close()
	log.Printf("control disconnected")
}

func (a *Agent) receive(ctx context.Context, line []byte) {
	m, err := protocol.DecodeGatewayMessage(line)
	switch {
	case protocol.IsUnknownType(err):
	case err != nil:
		log.Printf("control: bad message: %v", err)
		if messageType(line) == "welcome" {
			a.failBootOnUnreadableWelcome(err)
		}
	default:
		a.handle(ctx, m)
	}
}

func (a *Agent) failBootOnUnreadableWelcome(err error) {
	a.failBoot(&protocol.BootFailed{
		T:        "boot.failed",
		Hook:     "welcome",
		ExitCode: 1,
		Output:   fmt.Sprintf("glade-agent %s couldn't read the gateway's welcome (%v): rebuild the image with a glade-agent from the gateway's version", Version, err),
	})
}

func messageType(line []byte) string {
	var head struct {
		T string `json:"t"`
	}
	if json.Unmarshal(line, &head) != nil {
		return ""
	}
	return head.T
}

func (a *Agent) failBoot(m *protocol.BootFailed) {
	a.mu.Lock()
	a.bootFailed = m
	c := a.ctrl
	a.mu.Unlock()
	if c != nil {
		if err := c.write(m); err != nil {
			c.Close()
		}
	}
}

func (a *Agent) welcome(m *protocol.Welcome) {
	a.applyHostname(m.Hostname)
	a.mu.Lock()
	a.settings = settingsFrom(m)
	close(a.settingsCh)
	a.settingsCh = make(chan struct{})
	a.mu.Unlock()
	a.welcomeOnce.Do(func() {
		close(a.welcomed)
	})
}

func (a *Agent) handle(ctx context.Context, m any) {
	switch m := m.(type) {
	case *protocol.Welcome:
		a.welcome(m)
	case *protocol.Open:
		if m.Stream == "" || len(m.Stream) > 64 {
			a.send(&protocol.OpenError{T: "open.error", Stream: m.Stream, Message: "bad stream id"})
			return
		}
		go a.openDialHome(ctx, m.Stream)
	case *protocol.PrepareStop:
		go a.prepareStop(m.ID)
	case *protocol.APIResult:
		a.deliver(m.ID, m)
	case *protocol.CredentialsResult:
		a.deliver(m.ID, m)
	case *protocol.Ping:
		a.send(&protocol.Pong{T: "pong", ID: m.ID})
	}
}

func settingsFrom(w *protocol.Welcome) Settings {
	timeouts := w.HookTimeoutsS
	givenTimeouts := map[string]float64{
		"boot":  timeouts.Boot,
		"ready": timeouts.Ready,
		"stop":  timeouts.Stop,
	}

	s := Settings{
		ActivityInterval: secs(w.ActivityIntervalS, 15*time.Second),
		HookTimeouts:     map[string]time.Duration{},
	}
	for phase, def := range defaultHookTimeouts {
		s.HookTimeouts[phase] = secs(givenTimeouts[phase], def)
	}
	return s
}

func (a *Agent) deliver(id string, reply any) {
	a.mu.Lock()
	ch := a.pending[id]
	delete(a.pending, id)
	a.mu.Unlock()

	if ch != nil {
		ch <- reply
	}
}

func secs(v float64, def time.Duration) time.Duration {
	if v <= 0 {
		return def
	}
	return time.Duration(v * float64(time.Second))
}

func (a *Agent) getSettings() Settings {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.settings
}

func (a *Agent) watchSettings() (Settings, <-chan struct{}) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.settings, a.settingsCh
}

func (a *Agent) request(ctx context.Context, id string, m any, timeout time.Duration) (any, error) {
	ch := make(chan any, 1)
	a.mu.Lock()
	if a.ctrl == nil {
		a.mu.Unlock()
		return nil, errors.New("not connected to the gateway")
	}
	a.pending[id] = ch
	a.mu.Unlock()
	a.send(m)
	t := time.NewTimer(timeout)
	defer t.Stop()
	select {
	case r := <-ch:
		return r, nil
	case <-t.C:
	case <-ctx.Done():
	}
	a.mu.Lock()
	delete(a.pending, id)
	a.mu.Unlock()
	return nil, errors.New("the gateway did not answer in time")
}

func newID() string {
	b := make([]byte, 12)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func (a *Agent) boot(ctx context.Context) {
	select {
	case <-a.welcomed:
	case <-ctx.Done():
		return
	}
	if !a.bootHooks() {
		return
	}
	a.superviseRex(ctx)
}

func (a *Agent) bootHooks() bool {
	log.Printf("boot: running boot hooks")
	for _, h := range a.hooks("boot") {
		res := runHook(a.Procs, h, "boot", a.Env.Leaf, a.getSettings().HookTimeouts["boot"])
		a.send(hookMsg(res))
		if !res.OK {
			log.Printf("boot: hook %s failed (exit %d); not starting Rex", res.Hook, res.ExitCode)
			a.failBoot(&protocol.BootFailed{
				T:        "boot.failed",
				Hook:     res.Hook,
				ExitCode: res.ExitCode,
				Output:   res.Output,
			})
			return false
		}
	}
	return true
}

func hookMsg(r HookResult) *protocol.HookResult {
	return &protocol.HookResult{
		T:          "hook.result",
		Phase:      protocol.HookResultPhase(r.Phase),
		Hook:       r.Hook,
		OK:         r.OK,
		ExitCode:   r.ExitCode,
		Output:     r.Output,
		DurationMs: int(r.DurationMs),
	}
}

func (a *Agent) runPhase(phase string) bool {
	a.hookMu.Lock()
	defer a.hookMu.Unlock()
	ok := true
	for _, h := range a.hooks(phase) {
		timeout := a.getSettings().HookTimeouts[phase]
		res := runHook(a.Procs, h, phase, a.Env.Leaf, timeout)
		a.send(hookMsg(res))
		ok = ok && res.OK
	}
	return ok
}

func (a *Agent) prepareStop(id string) {
	ok := a.runPhase("stop")
	a.send(&protocol.PrepareStopDone{T: "prepareStop.done", ID: id, OK: ok})
}

func (a *Agent) userEnv() []string {
	env := []string{}
	path := defaultPATH
	for _, kv := range os.Environ() {
		k, v, _ := strings.Cut(kv, "=")
		switch {
		case strings.HasPrefix(k, "GLADE_"):
		case k == "HOME" || k == "USER" || k == "LOGNAME" || k == "SHELL" || k == "REX_SERVER":
		case k == "PATH":
			path = v
		default:
			env = append(env, kv)
		}
	}
	return append(env, "PATH="+path, "HOME="+a.Acct.Home, "USER="+a.Acct.Name,
		"LOGNAME="+a.Acct.Name, "SHELL="+a.Acct.Shell)
}

func (a *Agent) userCmd(name string, args ...string) (*exec.Cmd, error) {
	devnull, err := os.Open(os.DevNull)
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(name, args...)
	cmd.Dir = a.Acct.Home
	cmd.Env = a.userEnv()
	cmd.Stdin, cmd.Stdout, cmd.Stderr = devnull, os.Stderr, os.Stderr
	attr := &syscall.SysProcAttr{Setsid: true}
	dieWithParent(attr)
	if os.Getuid() == 0 {
		attr.Credential = &syscall.Credential{Uid: uint32(a.Acct.UID), Gid: uint32(a.Acct.GID),
			Groups: []uint32{uint32(a.Acct.GID)}}
	}
	cmd.SysProcAttr = attr
	return cmd, nil
}

func (a *Agent) superviseRex(ctx context.Context) {
	defer lockSpawnThread()()
	backoff := time.Second
	for ctx.Err() == nil {
		clearStaleSocket(a.Env.RexSocket)
		cmd, err := a.userCmd(a.Paths.RexBin, "server", "run", "--listen", "unix://"+a.Env.RexSocket,
			"--state-dir", a.Paths.RexState)
		if err != nil {
			log.Printf("rex: %v", err)
			return
		}
		started := time.Now()
		done, err := a.Procs.Start(cmd)
		cmd.Stdin.(*os.File).Close()
		if err != nil {
			log.Printf("rex: start: %v", err)
		} else {
			pid := cmd.Process.Pid
			cmd.Process.Release()
			rexDone := make(chan struct{})
			a.mu.Lock()
			a.rexPid, a.rexDone = pid, rexDone
			a.mu.Unlock()
			log.Printf("rex: started (pid %d) on %s", pid, a.Env.RexSocket)
			upCtx, cancel := context.WithCancel(ctx)
			go func() {
				if waitForSocket(upCtx, a.Env.RexSocket, time.Minute) {
					a.readyOnce.Do(func() { go a.onReady(ctx) })
				}
			}()
			ws := <-done
			cancel()
			a.mu.Lock()
			a.rexPid = 0
			a.mu.Unlock()
			close(rexDone)
			log.Printf("rex: exited (code %d)", exitCode(ws))
		}
		if ctx.Err() != nil {
			return
		}
		if time.Since(started) > time.Minute {
			backoff = time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, 30*time.Second)
	}
}

func (a *Agent) onReady(ctx context.Context) {
	a.mu.Lock()
	a.ready = true
	a.mu.Unlock()
	log.Printf("ready")
	a.send(&protocol.Ready{T: "ready"})
	a.runPhase("ready")
	if sc := strings.TrimSpace(a.Image.StartCommand); sc != "" && ctx.Err() == nil {
		cmd, err := a.userCmd("/bin/sh", "-c", sc)
		if err != nil {
			log.Printf("start command: %v", err)
			return
		}
		done, err := a.Procs.Start(cmd)
		cmd.Stdin.(*os.File).Close()
		if err != nil {
			log.Printf("start command: %v", err)
			return
		}
		pid := cmd.Process.Pid
		cmd.Process.Release()
		a.mu.Lock()
		a.startPid = pid
		a.mu.Unlock()
		log.Printf("start command running (pid %d)", pid)
		go func() {
			ws := <-done
			a.mu.Lock()
			a.startPid = 0
			a.mu.Unlock()
			log.Printf("start command exited (code %d)", exitCode(ws))
		}()
	}
}

func waitForSocket(ctx context.Context, path string, max time.Duration) bool {
	deadline := time.Now().Add(max)
	for time.Now().Before(deadline) {
		c, err := net.DialTimeout("unix", path, time.Second)
		if err == nil {
			c.Close()
			return true
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(100 * time.Millisecond):
		}
	}
	return false
}

func clearStaleSocket(path string) {
	if _, err := os.Lstat(path); err != nil {
		return
	}
	if c, err := net.DialTimeout("unix", path, time.Second); err == nil {
		c.Close()
		return
	}
	os.Remove(path)
}

func (a *Agent) Shutdown(grace time.Duration) {
	a.mu.Lock()
	rex, start, rexDone := a.rexPid, a.startPid, a.rexDone
	a.mu.Unlock()
	if os.Getpid() == 1 {
		syscall.Kill(-1, syscall.SIGTERM)
	} else {
		for _, pid := range []int{rex, start} {
			if pid > 0 {
				syscall.Kill(-pid, syscall.SIGTERM)
			}
		}
	}
	if rex > 0 && rexDone != nil {
		select {
		case <-rexDone:
		case <-time.After(grace):
			log.Printf("rex did not exit within %s", grace)
		}
	}
}

func (a *Agent) activityLoop(ctx context.Context) {
	select {
	case <-a.welcomed:
	case <-ctx.Done():
		return
	}
	meter := &CPUMeter{UID: a.Acct.UID}
	meter.Sample()
	last := time.Now()
	for {
		s, changed := a.watchSettings()
		select {
		case <-ctx.Done():
			return
		case <-changed:
			continue
		case <-time.After(s.ActivityInterval):
		}
		if !a.connected() {
			continue
		}
		now := time.Now()
		a.send(&protocol.Activity{
			T:           "activity",
			CPUMs:       int(meter.Sample()),
			StreamBytes: int(a.streamBytes.Swap(0)),
			IntervalMs:  int(now.Sub(last).Milliseconds()),
		})
		last = now
	}
}
