package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"glade.dev/agent/src/protocol"
)

func (a *Agent) gatewayURL() string {
	return strings.TrimRight(a.Env.URL, "/") + AgentPath
}

func (a *Agent) dialWS(ctx context.Context, preamble any) (net.Conn, error) {
	hctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	c, resp, err := websocket.Dial(hctx, a.gatewayURL(), &websocket.DialOptions{
		Subprotocols: []string{Subprotocol},
		HTTPHeader:   http.Header{"Authorization": []string{"Bearer " + a.Env.Token}},
	})
	if err != nil {
		if resp != nil {
			return nil, fmt.Errorf("dial %s: HTTP %d: %w", a.gatewayURL(), resp.StatusCode, err)
		}
		return nil, fmt.Errorf("dial %s: %w", a.gatewayURL(), err)
	}
	if c.Subprotocol() != Subprotocol {
		c.Close(websocket.StatusProtocolError, "subprotocol")
		return nil, fmt.Errorf("gateway did not accept subprotocol %s", Subprotocol)
	}
	nc := websocket.NetConn(ctx, c, websocket.MessageBinary)
	b, _ := json.Marshal(preamble)
	nc.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if _, err := nc.Write(append(b, '\n')); err != nil {
		nc.Close()
		return nil, err
	}
	nc.SetWriteDeadline(time.Time{})
	return nc, nil
}

func (a *Agent) dialHomeLoop(ctx context.Context) {
	backoff := time.Second
	for ctx.Err() == nil {
		preamble := &protocol.ControlPreamble{T: "control", Leaf: new(a.Env.Leaf), Protocol: Protocol}
		nc, err := a.dialWS(ctx, preamble)
		if err != nil {
			log.Printf("control: %v", err)
		} else {
			began := time.Now()
			a.serveControl(ctx, newCtrlConn(nc, nil))
			if time.Since(began) > 30*time.Second {
				backoff = time.Second
			}
		}
		if ctx.Err() != nil {
			return
		}
		wait := backoff/2 + rand.N(backoff/2+1)
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		backoff = min(backoff*2, 30*time.Second)
	}
}

func (a *Agent) openDialHome(ctx context.Context, id string) {
	rex, err := net.DialTimeout("unix", a.Env.RexSocket, 5*time.Second)
	if err != nil {
		a.send(&protocol.OpenError{T: "open.error", Stream: id, Message: "rex: " + err.Error()})
		return
	}

	preamble := &protocol.StreamPreamble{T: "stream", Leaf: new(a.Env.Leaf), Stream: id}
	nc, err := a.dialWS(ctx, preamble)
	if err != nil {
		rex.Close()
		a.send(&protocol.OpenError{T: "open.error", Stream: id, Message: err.Error()})
		return
	}
	a.pipe(nc, nc, rex)
}

func (a *Agent) pipe(r io.Reader, gw net.Conn, rex net.Conn) {
	var once sync.Once
	closeBoth := func() { once.Do(func() { gw.Close(); rex.Close() }) }
	done := make(chan struct{}, 2)
	go func() {
		io.Copy(countingWriter{rex, &a.streamBytes}, r)
		closeBoth()
		done <- struct{}{}
	}()
	go func() {
		io.Copy(countingWriter{gw, &a.streamBytes}, rex)
		closeBoth()
		done <- struct{}{}
	}()
	<-done
	<-done
}

type counter interface{ Add(int64) int64 }

type countingWriter struct {
	w io.Writer
	n counter
}

func (c countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n.Add(int64(n))
	return n, err
}

func listenUnix(path string, mode os.FileMode) (net.Listener, error) {
	clearStaleSocket(path)
	if _, err := os.Lstat(path); err == nil {
		return nil, fmt.Errorf("%s is in use", path)
	}
	ln, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, mode); err != nil {
		ln.Close()
		return nil, err
	}
	return ln, nil
}

func (a *Agent) serveLocal(ln net.Listener, h func(net.Conn)) {
	for {
		c, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			log.Printf("accept: %v", err)
			time.Sleep(100 * time.Millisecond)
			continue
		}
		go h(c)
	}
}

func readFirstLine(c net.Conn, decode func([]byte) (any, error)) (*bufio.Reader, any, error) {
	br := bufio.NewReader(c)
	c.SetReadDeadline(time.Now().Add(30 * time.Second))
	line, err := br.ReadSlice('\n')
	c.SetReadDeadline(time.Time{})
	if err != nil {
		return br, nil, err
	}

	m, err := decode(line)
	return br, m, err
}

func writeLine(c net.Conn, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	c.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_, err = c.Write(append(b, '\n'))
	c.SetWriteDeadline(time.Time{})
	return err
}

func (a *Agent) handleAgentConn(c net.Conn) {
	br, m, err := readFirstLine(c, protocol.DecodeAgentSockLine)
	if unknown, isUnknown := errors.AsType[*protocol.UnknownTypeError](err); isUnknown {
		log.Printf("agent.sock: unknown first line %q", unknown.T)
		c.Close()
		return
	}
	if err != nil {
		log.Printf("agent.sock: bad first line: %v", err)
		c.Close()
		return
	}

	switch m := m.(type) {
	case *protocol.ControlPreamble:
		if m.Protocol != Protocol {
			log.Printf("agent.sock: control protocol %q, speaking %s", m.Protocol, Protocol)
		}
		a.serveControl(a.ctx, newCtrlConn(c, br))
	case *protocol.StreamPreamble:
		rex, err := net.DialTimeout("unix", a.Env.RexSocket, 5*time.Second)
		if err != nil {
			writeLine(c, &protocol.StreamError{T: "stream.error", Message: "rex: " + err.Error()})
			c.Close()
			return
		}
		if err := writeLine(c, &protocol.StreamOK{T: "stream.ok"}); err != nil {
			rex.Close()
			c.Close()
			return
		}
		a.pipe(br, c, rex)
	case *protocol.LocalCredentialsRequest:
		defer c.Close()
		writeLine(c, a.credentials(m.Name))
	}
}

func (a *Agent) credentials(name string) *protocol.LocalCredentialsReply {
	id := newID()
	req := &protocol.Credentials{T: "credentials", ID: id, Name: name}
	reply, err := a.request(a.ctx, id, req, 60*time.Second)
	if err != nil {
		return &protocol.LocalCredentialsReply{OK: false, Error: new(err.Error())}
	}

	r, isCredentials := reply.(*protocol.CredentialsResult)
	if !isCredentials {
		return &protocol.LocalCredentialsReply{OK: false, Error: new(wrongReply)}
	}
	return &protocol.LocalCredentialsReply{OK: r.OK, Value: r.Value, Error: r.Error}
}

const wrongReply = "the gateway answered with the wrong kind of reply"

func (a *Agent) handleCLIConn(c net.Conn) {
	defer c.Close()
	_, line, err := readFirstLine(c, protocol.DecodeCLISockLine)
	if err != nil {
		writeLine(c, cliError(400, "expected one {\"t\":\"api\",…} line"))
		return
	}

	m := line.(*protocol.LocalAPIRequest)
	if !strings.HasPrefix(m.Path, "/v1/") {
		writeLine(c, cliError(400, "path must start with /v1/"))
		return
	}

	method := strings.ToUpper(m.Method)
	if method == "" {
		method = "GET"
	}

	id := newID()
	req := &protocol.API{T: "api", ID: id, Method: method, Path: m.Path, Body: m.Body}
	reply, err := a.request(a.ctx, id, req, 5*time.Minute)
	if err != nil {
		writeLine(c, cliError(503, err.Error()))
		return
	}

	r, isAPI := reply.(*protocol.APIResult)
	if !isAPI {
		writeLine(c, cliError(503, wrongReply))
		return
	}
	writeLine(c, &protocol.LocalAPIReply{Status: r.Status, Body: &r.Body})
}

func cliError(status int, message string) *protocol.LocalAPIReply {
	return &protocol.LocalAPIReply{Status: status, Error: &message}
}
