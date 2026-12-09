package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadEnv(t *testing.T) {
	file := filepath.Join(t.TempDir(), "env")
	lines := "# comment\n" +
		"GLADE_URL=https://g.example\n" +
		"export GLADE_LEAF=\"leaf_1\"\n" +
		"\n" +
		"GLADE_TOKEN='tok=en'\n" +
		"GLADE_CHANNEL=stdio\n"
	os.WriteFile(file, []byte(lines), 0o600)

	for _, k := range envKeys {
		t.Setenv(k, "")
		os.Unsetenv(k)
	}
	t.Setenv("GLADE_REX_SOCKET", "/run/glade/rex.sock")
	t.Setenv("GLADE_LEAF", "leaf_from_the_environment")

	e, err := LoadEnv(file)
	if err != nil {
		t.Fatal(err)
	}
	want := Env{
		URL:       "https://g.example",
		Leaf:      "leaf_1",
		Token:     "tok=en",
		RexSocket: "/run/glade/rex.sock",
		Channel:   "stdio",
	}
	if e != want {
		t.Fatalf("got %+v want %+v", e, want)
	}

	os.WriteFile(file, []byte("GLADE_LEAF=x\n"), 0o600)
	if _, err := LoadEnv(file); err == nil {
		t.Fatal("dial-home without URL/token should fail")
	}
}
