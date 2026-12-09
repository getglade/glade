package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

var Version = "dev"

func main() {
	// Rex starts a session's command (its image's ENTRYPOINT and CMD, which may be glade or welcome) as a
	// login program: its name starts with "-".
	switch strings.TrimPrefix(filepath.Base(os.Args[0]), "-") {
	case "glade":
		os.Exit(runCLI(os.Args[1:]))
	case "welcome":
		os.Exit(runWelcome())
	}
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	args := os.Args[2:]
	switch os.Args[1] {
	case "daemon":
		os.Exit(runDaemon(args))
	case "attach":
		os.Exit(runAttach(DefaultPaths().AgentSock))
	case "credentials":
		if len(args) != 1 {
			fmt.Fprintln(os.Stderr, "usage: glade-agent credentials <name>")
			os.Exit(2)
		}
		os.Exit(runCredentials(DefaultPaths().AgentSock, args[0], os.Stdout, os.Stderr))
	case "version", "--version", "-v":
		fmt.Printf("glade-agent %s (protocol %s)\n", Version, Protocol)
	case "glade", "cli":
		os.Exit(runCLI(args))
	default:
		usage()
		os.Exit(2)
	}
}

func usage() {
	fmt.Fprint(os.Stderr, `usage:
  glade-agent daemon [--env-file /run/glade/env]
  glade-agent attach
  glade-agent credentials <name>
  glade-agent version
  glade <command>   (when invoked as glade; see glade help)
  welcome           (when invoked as welcome: glade welcome)
`)
}
