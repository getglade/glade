package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"testing"
)

const samplesFile = "../../packages/protocol/schema/samples.json"

var validLabel = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

func hostnameSamples(t *testing.T) []struct{ Name, Hostname string } {
	t.Helper()
	data, err := os.ReadFile(samplesFile)
	if err != nil {
		t.Fatal(err)
	}

	var s struct {
		Hostnames []struct{ Name, Hostname string } `json:"hostnames"`
	}
	if err := json.Unmarshal(data, &s); err != nil {
		t.Fatal(err)
	}
	if len(s.Hostnames) == 0 {
		t.Fatal("samples.json has no hostnames")
	}
	return s.Hostnames
}

func TestSanitizeHostnameMatchesTheSamples(t *testing.T) {
	for _, c := range hostnameSamples(t) {
		got := sanitizeHostname(c.Name)
		if got != c.Hostname {
			t.Errorf("sanitizeHostname(%q) = %q, want %q", c.Name, got, c.Hostname)
		}
		if !validLabel.MatchString(got) {
			t.Errorf("sanitizeHostname(%q) = %q, not a valid label", c.Name, got)
		}
		if again := sanitizeHostname(got); again != got {
			t.Errorf("sanitizeHostname(%q) = %q, changed a valid label", got, again)
		}
	}
}

const imageHosts = "127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost\n# the image's comment\n"

func TestHostsWithNameAddsOneMarkedLine(t *testing.T) {
	got := hostsWithName(imageHosts, "dev")

	want := imageHosts + "127.0.1.1\tdev\t# glade-agent\n"
	if got != want {
		t.Fatalf("got %q\nwant %q", got, want)
	}
}

func TestHostsWithNameReplacesItsLineInPlace(t *testing.T) {
	before := "127.0.0.1\tlocalhost\n127.0.1.1\told\t# glade-agent\n10.0.0.2\tdb\n"

	got := hostsWithName(before, "dev")

	want := "127.0.0.1\tlocalhost\n127.0.1.1\tdev\t# glade-agent\n10.0.0.2\tdb\n"
	if got != want {
		t.Fatalf("got %q\nwant %q", got, want)
	}
	if again := hostsWithName(got, "dev"); again != got {
		t.Fatalf("a second pass changed it: %q", again)
	}
}

func TestHostsWithNameKeepsOnlyOneMarkedLine(t *testing.T) {
	before := "127.0.1.1\ta\t# glade-agent\n127.0.0.1\tlocalhost\n127.0.1.1\tb\t# glade-agent\n"

	got := hostsWithName(before, "dev")

	want := "127.0.1.1\tdev\t# glade-agent\n127.0.0.1\tlocalhost\n"
	if got != want {
		t.Fatalf("got %q\nwant %q", got, want)
	}
}

func TestHostsWithNameEndsAnUnfinishedLastLine(t *testing.T) {
	got := hostsWithName("127.0.0.1 localhost", "dev")

	want := "127.0.0.1 localhost\n127.0.1.1\tdev\t# glade-agent\n"
	if got != want {
		t.Fatalf("got %q\nwant %q", got, want)
	}
}

func tempEtc(t *testing.T) Paths {
	t.Helper()
	dir := t.TempDir()
	p := Paths{EtcHostname: filepath.Join(dir, "hostname"), EtcHosts: filepath.Join(dir, "hosts")}
	if err := os.WriteFile(p.EtcHostname, []byte("0123abcd\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p.EtcHosts, []byte(imageHosts), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestNameHostWritesTheFiles(t *testing.T) {
	p := tempEtc(t)
	var set []string

	err := nameHost(p, "dev", func(name string) error {
		set = append(set, name)
		return nil
	})

	if err != nil {
		t.Fatal(err)
	}
	if len(set) != 1 || set[0] != "dev" {
		t.Fatalf("sethostname calls: %q", set)
	}
	if got := readFile(t, p.EtcHostname); got != "dev\n" {
		t.Fatalf("hostname file: %q", got)
	}
	if got := readFile(t, p.EtcHosts); got != imageHosts+"127.0.1.1\tdev\t# glade-agent\n" {
		t.Fatalf("hosts file: %q", got)
	}
}

func TestNameHostTouchesNoFileWhenTheKernelRefuses(t *testing.T) {
	p := tempEtc(t)

	err := nameHost(p, "dev", func(string) error { return syscall.EPERM })

	if !errors.Is(err, syscall.EPERM) {
		t.Fatalf("err = %v", err)
	}
	if got := readFile(t, p.EtcHostname); got != "0123abcd\n" {
		t.Fatalf("hostname file: %q", got)
	}
	if got := readFile(t, p.EtcHosts); got != imageHosts {
		t.Fatalf("hosts file: %q", got)
	}
}

// A directory stands in for a read-only file, since root (as in test-linux.sh) can write one.
func TestNameHostWritesHostsWhenTheHostnameFileCantBeWritten(t *testing.T) {
	p := tempEtc(t)
	p.EtcHostname = filepath.Join(t.TempDir(), "hostname")
	if err := os.Mkdir(p.EtcHostname, 0o755); err != nil {
		t.Fatal(err)
	}

	err := nameHost(p, "dev", func(string) error { return nil })

	if err == nil {
		t.Fatal("expected the hostname file's error")
	}
	if got := readFile(t, p.EtcHosts); got != imageHosts+"127.0.1.1\tdev\t# glade-agent\n" {
		t.Fatalf("hosts file: %q", got)
	}
}

func TestWelcomeSetsTheHostnameOnlyWhenItChanges(t *testing.T) {
	a := &Agent{Paths: tempEtc(t)}
	var set []string
	a.sethostname = func(name string) error {
		set = append(set, name)
		return nil
	}

	a.applyHostname(nil)
	a.applyHostname(new("My Dev"))
	a.applyHostname(new("my-dev"))
	a.applyHostname(new("renamed"))

	if strings.Join(set, ",") != "my-dev,renamed" {
		t.Fatalf("sethostname calls: %q", set)
	}
	if got := readFile(t, a.Paths.EtcHostname); got != "renamed\n" {
		t.Fatalf("hostname file: %q", got)
	}
	want := imageHosts + "127.0.1.1\trenamed\t# glade-agent\n"
	if got := readFile(t, a.Paths.EtcHosts); got != want {
		t.Fatalf("hosts file: %q", got)
	}
}

func TestWelcomeTriesAFailedNameOnce(t *testing.T) {
	a := &Agent{Paths: tempEtc(t)}
	calls := 0
	a.sethostname = func(string) error {
		calls++
		return syscall.EPERM
	}

	a.applyHostname(new("dev"))
	a.applyHostname(new("dev"))

	if calls != 1 {
		t.Fatalf("sethostname calls: %d", calls)
	}
}

func TestSethostnameInAContainer(t *testing.T) {
	expect := os.Getenv("GLADE_TEST_SETHOSTNAME")
	if runtime.GOOS != "linux" || expect == "" {
		t.Skip("runs in scripts/test-linux.sh")
	}
	before, _ := os.Hostname()

	switch expect {
	case "works":
		p := Paths{EtcHostname: "/etc/hostname", EtcHosts: "/etc/hosts"}
		hostsBefore := readFile(t, p.EtcHosts)
		a := &Agent{Paths: p, sethostname: setKernelHostname}

		a.applyHostname(new("My Leaf"))

		if got, _ := os.Hostname(); got != "my-leaf" {
			t.Fatalf("hostname %q", got)
		}
		if got := readFile(t, p.EtcHostname); got != "my-leaf\n" {
			t.Fatalf("/etc/hostname: %q", got)
		}
		hosts := readFile(t, p.EtcHosts)
		if !strings.HasPrefix(hosts, hostsBefore) || !strings.Contains(hosts, "127.0.1.1\tmy-leaf\t# glade-agent\n") {
			t.Fatalf("/etc/hosts: %q", hosts)
		}
	case "fails":
		p := tempEtc(t)
		err := nameHost(p, "my-leaf", setKernelHostname)

		if !errors.Is(err, syscall.EPERM) {
			t.Fatalf("err = %v", err)
		}
		if got, _ := os.Hostname(); got != before {
			t.Fatalf("hostname changed to %q", got)
		}
		if got := readFile(t, p.EtcHosts); got != imageHosts {
			t.Fatalf("hosts file: %q", got)
		}
	default:
		t.Fatalf("GLADE_TEST_SETHOSTNAME=%q", expect)
	}
}
