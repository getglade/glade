package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"strings"
)

// The longest hostname label DNS allows (RFC 1035).
const hostnameLabelMax = 63

const hostsMarker = "# glade-agent"

const hostsAddress = "127.0.1.1"

func sanitizeHostname(name string) string {
	var b strings.Builder
	lastHyphen := false
	for _, r := range name {
		var c byte
		switch {
		case r >= 'A' && r <= 'Z':
			c = byte(r - 'A' + 'a')
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			c = byte(r)
		default:
			c = '-'
		}

		if c == '-' && lastHyphen {
			continue
		}
		lastHyphen = c == '-'
		b.WriteByte(c)
	}

	label := strings.Trim(b.String(), "-")
	if len(label) > hostnameLabelMax {
		label = strings.Trim(label[:hostnameLabelMax], "-")
	}
	if label == "" {
		return "leaf"
	}
	return label
}

func hostsWithName(content, name string) string {
	ours := hostsAddress + "\t" + name + "\t" + hostsMarker

	lines := strings.SplitAfter(content, "\n")
	var out strings.Builder
	replaced := false
	for _, line := range lines {
		if line == "" {
			continue
		}

		body := strings.TrimRight(line, "\r\n")
		if !strings.HasSuffix(strings.TrimSpace(body), hostsMarker) {
			out.WriteString(line)
			continue
		}
		if replaced {
			continue
		}
		out.WriteString(ours + "\n")
		replaced = true
	}

	if !replaced {
		if out.Len() > 0 && !strings.HasSuffix(out.String(), "\n") {
			out.WriteString("\n")
		}
		out.WriteString(ours + "\n")
	}
	return out.String()
}

// Docker and other runtimes bind-mount /etc/hosts and /etc/hostname, and a rename onto a mount
// point fails, so writeInPlace truncates and rewrites the file.
func writeInPlace(path, data string) error {
	current, err := os.ReadFile(path)
	if err == nil && string(current) == data {
		return nil
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}

	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.WriteString(data); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

func nameHost(p Paths, name string, set func(string) error) error {
	current, _ := os.Hostname()
	if current != name {
		if err := set(name); err != nil {
			return fmt.Errorf("sethostname: %w", err)
		}
	}

	hostnameErr := writeInPlace(p.EtcHostname, name+"\n")
	return errors.Join(hostnameErr, writeHosts(p.EtcHosts, name))
}

func writeHosts(path string, name string) error {
	hosts, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return writeInPlace(path, hostsWithName(string(hosts), name))
}

func (a *Agent) applyHostname(hostname *string) {
	if hostname == nil {
		return
	}
	name := sanitizeHostname(*hostname)

	a.hostMu.Lock()
	defer a.hostMu.Unlock()
	if name == a.requestedHostname {
		return
	}
	a.requestedHostname = name

	if err := nameHost(a.Paths, name, a.sethostname); err != nil {
		current, _ := os.Hostname()
		log.Printf("hostname: couldn't name this leaf %q (hostname is %q): %v", name, current, err)
		return
	}
	log.Printf("hostname: %s", name)
}
