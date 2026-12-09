package protocol

//go:generate go tool go-jsonschema -p protocol --capitalization ID,API,CPU,OK --tags json -o agent.gen.go ../../../packages/protocol/schema/agent.json

import (
	"encoding/json"
	"errors"
	"fmt"
)

type UnknownTypeError struct {
	T string
}

func (e *UnknownTypeError) Error() string {
	return fmt.Sprintf("unknown message type %q", e.T)
}

func IsUnknownType(err error) bool {
	var unknown *UnknownTypeError
	return errors.As(err, &unknown)
}

type kind map[string]func() any

var preambles = kind{
	"control": func() any { return &ControlPreamble{} },
	"stream":  func() any { return &StreamPreamble{} },
}

var gatewayMessages = kind{
	"welcome":            func() any { return &Welcome{} },
	"open":               func() any { return &Open{} },
	"prepareStop":        func() any { return &PrepareStop{} },
	"api.result":         func() any { return &APIResult{} },
	"credentials.result": func() any { return &CredentialsResult{} },
	"ping":               func() any { return &Ping{} },
}

var agentMessages = kind{
	"hello":            func() any { return &Hello{} },
	"ready":            func() any { return &Ready{} },
	"boot.failed":      func() any { return &BootFailed{} },
	"activity":         func() any { return &Activity{} },
	"open.error":       func() any { return &OpenError{} },
	"hook.result":      func() any { return &HookResult{} },
	"prepareStop.done": func() any { return &PrepareStopDone{} },
	"api":              func() any { return &API{} },
	"credentials":      func() any { return &Credentials{} },
	"pong":             func() any { return &Pong{} },
}

var localRequests = kind{
	"credentials": func() any { return &LocalCredentialsRequest{} },
	"api":         func() any { return &LocalAPIRequest{} },
}

var agentSockLines = kind{
	"control":     preambles["control"],
	"stream":      preambles["stream"],
	"credentials": localRequests["credentials"],
}

var cliSockLines = kind{
	"api": localRequests["api"],
}

func (k kind) decode(line []byte) (any, error) {
	var head struct {
		T string `json:"t"`
	}
	if err := json.Unmarshal(line, &head); err != nil {
		return nil, err
	}
	if head.T == "" {
		return nil, errors.New(`no "t"`)
	}

	newMsg, known := k[head.T]
	if !known {
		return nil, &UnknownTypeError{T: head.T}
	}

	msg := newMsg()
	if err := json.Unmarshal(line, msg); err != nil {
		return nil, err
	}
	return msg, nil
}

func DecodeGatewayMessage(line []byte) (any, error) {
	return gatewayMessages.decode(line)
}

func DecodeAgentSockLine(line []byte) (any, error) {
	return agentSockLines.decode(line)
}

func DecodeCLISockLine(line []byte) (any, error) {
	return cliSockLines.decode(line)
}

func EncodeAgentMessage(msg any) ([]byte, error) {
	line, err := json.Marshal(msg)
	if err != nil {
		return nil, err
	}

	if _, err := agentMessages.decode(line); err != nil {
		return nil, fmt.Errorf("%T doesn't match the protocol: %w", msg, err)
	}
	return line, nil
}
