package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
)

const (
	Protocol    = "1"
	Subprotocol = "glade.agent.v1"
	AgentPath   = "/agent/v1"
	defaultPATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
)

type Paths struct {
	RunDir      string
	AgentSock   string
	CLISock     string
	EnvFile     string
	RexBin      string
	HooksDir    string
	AgentJSON   string
	RexState    string
	GladeLink   string
	EtcHostname string
	EtcHosts    string
}

func DefaultPaths() Paths {
	return Paths{
		RunDir:      "/run/glade",
		AgentSock:   "/run/glade/agent.sock",
		CLISock:     "/run/glade/cli.sock",
		EnvFile:     "/run/glade/env",
		RexBin:      "/opt/glade/rex/rex",
		HooksDir:    "/opt/glade/hooks.d",
		AgentJSON:   "/opt/glade/agent.json",
		RexState:    "/var/lib/glade/rex",
		GladeLink:   "/usr/local/bin/glade",
		EtcHostname: "/etc/hostname",
		EtcHosts:    "/etc/hosts",
	}
}

type Env struct {
	URL       string
	Leaf      string
	Token     string
	RexSocket string
	Channel   string
}

var envKeys = []string{"GLADE_URL", "GLADE_LEAF", "GLADE_TOKEN", "GLADE_REX_SOCKET", "GLADE_CHANNEL"}

func LoadEnv(file string) (Env, error) {
	vals := map[string]string{}
	for _, k := range envKeys {
		if v, ok := os.LookupEnv(k); ok {
			vals[k] = v
		}
	}
	if file != "" {
		fv, err := parseEnvFile(file)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return Env{}, err
		}
		for k, v := range fv {
			vals[k] = v
		}
	}
	e := Env{
		URL:       vals["GLADE_URL"],
		Leaf:      vals["GLADE_LEAF"],
		Token:     vals["GLADE_TOKEN"],
		RexSocket: vals["GLADE_REX_SOCKET"],
		Channel:   vals["GLADE_CHANNEL"],
	}
	if e.Channel == "" {
		e.Channel = "dial-home"
	}
	if e.RexSocket == "" {
		e.RexSocket = "/run/glade/rex.sock"
	}
	return e, e.validate()
}

func (e Env) validate() error {
	if e.Leaf == "" {
		return errors.New("GLADE_LEAF is not set")
	}
	switch e.Channel {
	case "dial-home":
		if e.URL == "" || e.Token == "" {
			return errors.New("dial-home needs GLADE_URL and GLADE_TOKEN")
		}
	case "stdio":
	default:
		return fmt.Errorf("GLADE_CHANNEL %q is not dial-home or stdio", e.Channel)
	}
	if !strings.HasPrefix(e.RexSocket, "/") {
		return fmt.Errorf("GLADE_REX_SOCKET %q is not an absolute path", e.RexSocket)
	}
	return nil
}

func parseEnvFile(path string) (map[string]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	out := map[string]string{}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if len(v) >= 2 && (v[0] == '"' && v[len(v)-1] == '"' || v[0] == '\'' && v[len(v)-1] == '\'') {
			v = v[1 : len(v)-1]
		}
		out[k] = v
	}
	return out, sc.Err()
}

type ImageConfig struct {
	User         string `json:"user"`
	UID          int    `json:"uid"`
	Shell        string `json:"shell"`
	StartCommand string `json:"startCommand"`
}

func LoadImageConfig(path string) (ImageConfig, error) {
	c := ImageConfig{}
	b, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return c, err
	}
	if err == nil && len(strings.TrimSpace(string(b))) > 0 {
		if err := json.Unmarshal(b, &c); err != nil {
			return c, fmt.Errorf("%s: %w", path, err)
		}
	}
	if c.User == "" {
		c.User = "glade"
	}
	if c.UID == 0 && c.User != "root" {
		c.UID = 1000
	}
	if c.Shell == "" {
		c.Shell = "/bin/sh"
	}
	return c, nil
}
