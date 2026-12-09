package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"text/tabwriter"
	"time"

	"glade.dev/agent/src/protocol"
)

const cliHelp = `usage: glade [--json] <command>

  whoami               show this leaf and the owner it acts for
  ls                   list your leaves
  new <name>           create a leaf and start it
  open <leaf> [label]  open a Rex session on a leaf
  start <leaf>         start (wake) a leaf
  stop <leaf>          stop a leaf
  rm <leaf>            delete a leaf and its files
  sessions <leaf>      list a leaf's Rex sessions
  welcome              show the welcome screen (also: welcome)
  help                 show this help

A <leaf> is a leaf's name or ID. --json prints the API's JSON instead.
`

type apiReply struct {
	Status int
	Body   json.RawMessage
	Error  string
}

// apiCaller calls the public API as the leaf's owner. callAPI does it through the agent's cli.sock.
type apiCaller func(method, path string, body any) (apiReply, error)

func callAPI(method, path string, body any) (apiReply, error) {
	req := &protocol.LocalAPIRequest{T: "api", Method: method, Path: path}
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return apiReply{}, err
		}
		req.Body = new(json.RawMessage(raw))
	}

	var r protocol.LocalAPIReply
	if err := localRequest(DefaultPaths().CLISock, req, &r, 6*time.Minute); err != nil {
		return apiReply{}, err
	}

	reply := apiReply{Status: r.Status}
	if r.Body != nil {
		reply.Body = *r.Body
	}
	if r.Error != nil {
		reply.Error = *r.Error
	}
	return reply, nil
}

func runCLI(args []string) int {
	c := &cli{call: callAPI, stdout: os.Stdout, stderr: os.Stderr}
	return c.run(args)
}

// cli is one run of the glade command.
type cli struct {
	call   apiCaller
	stdout io.Writer
	stderr io.Writer
	asJSON bool
}

func (c *cli) run(args []string) int {
	var rest []string
	for _, a := range args {
		switch a {
		case "--json":
			c.asJSON = true
		case "-h", "--help":
			fmt.Fprint(c.stdout, cliHelp)
			return 0
		default:
			rest = append(rest, a)
		}
	}
	if len(rest) == 0 {
		fmt.Fprint(c.stderr, cliHelp)
		return 2
	}

	cmd, params := rest[0], rest[1:]
	switch cmd {
	case "help":
		fmt.Fprint(c.stdout, cliHelp)
		return 0
	case "welcome":
		return runWelcome()
	case "whoami":
		return c.whoami()
	case "ls":
		return c.ls()
	case "new":
		if len(params) != 1 {
			return c.usage("new <name>")
		}
		return c.newLeaf(params[0])
	case "open":
		if len(params) != 1 && len(params) != 2 {
			return c.usage("open <leaf> [label]")
		}
		label := ""
		if len(params) == 2 {
			label = params[1]
		}
		return c.open(params[0], label)
	case "start", "stop":
		if len(params) != 1 {
			return c.usage(cmd + " <leaf>")
		}
		return c.startOrStop(cmd, params[0])
	case "rm":
		if len(params) != 1 {
			return c.usage("rm <leaf>")
		}
		return c.rm(params[0])
	case "sessions":
		if len(params) != 1 {
			return c.usage("sessions <leaf>")
		}
		return c.sessions(params[0])
	default:
		fmt.Fprintf(c.stderr, "glade: unknown command %q\n\n%s", cmd, cliHelp)
		return 2
	}
}

func (c *cli) usage(command string) int {
	fmt.Fprintf(c.stderr, "usage: glade %s\n", command)
	return 2
}

func (c *cli) whoami() int {
	body, ok := c.do("GET", "/v1/me", nil)
	if !ok {
		return 1
	}
	if c.asJSON {
		return c.printJSON(body)
	}

	me := obj(body)
	tw := tabwriter.NewWriter(c.stdout, 0, 4, 2, ' ', 0)
	switch str(me["kind"]) {
	case "leaf":
		fmt.Fprintf(tw, "leaf\t%s\n", leafTitle(str(me["leafName"]), str(me["leafId"])))
		fmt.Fprintf(tw, "owner\t%s\n", str(me["owner"]))
	case "owner":
		fmt.Fprintf(tw, "owner\t%s\n", str(me["owner"]))
	default:
		fmt.Fprintln(tw, str(me["kind"]))
	}
	tw.Flush()
	return 0
}

func (c *cli) ls() int {
	body, ok := c.do("GET", "/v1/leaves", nil)
	if !ok {
		return 1
	}
	if c.asJSON {
		return c.printJSON(body)
	}

	tw := tabwriter.NewWriter(c.stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "NAME\tSTATE\tPROVIDER\tID")
	for _, l := range listOf(body) {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", str(l["name"]), str(l["state"]), str(l["provider"]), str(l["id"]))
	}
	tw.Flush()
	return 0
}

// newLeaf creates a leaf, then starts it. A leaf that is created but doesn't start is kept.
func (c *cli) newLeaf(name string) int {
	created, ok := c.do("POST", "/v1/leaves", map[string]any{"name": name})
	if !ok {
		return 1
	}
	leaf := obj(created)
	id := str(leaf["id"])
	name = firstNonEmpty(str(leaf["name"]), name)
	if !c.asJSON {
		fmt.Fprintf(c.stdout, "created %s (%s)\n", name, id)
	}

	started, ok := c.do("POST", leafPath(id, "/start"), map[string]any{})
	if !ok {
		fmt.Fprintf(c.stderr, "glade: %s was created but didn't start; it is kept: glade start %s tries again, glade rm %s deletes it\n", name, name, name)
		if c.asJSON {
			c.printJSON(created)
		}
		return 1
	}
	if c.asJSON {
		return c.printJSON(started)
	}
	fmt.Fprintf(c.stdout, "%s: %s\n", name, firstNonEmpty(str(obj(started)["state"]), "start requested"))
	return 0
}

func (c *cli) open(name, label string) int {
	id, ok := c.resolve(name)
	if !ok {
		return 1
	}
	request := map[string]any{}
	if label != "" {
		request["label"] = label
	}
	body, ok := c.do("POST", leafPath(id, "/sessions"), request)
	if !ok {
		return 1
	}
	if c.asJSON {
		return c.printJSON(body)
	}

	s := obj(body)
	session := "a session"
	if l := str(s["label"]); l != "" {
		session = "session " + l
	}
	fmt.Fprintf(c.stdout, "opened %s on %s (%s)\n", session, name, str(s["sessionId"]))
	if s["waiting"] == true {
		fmt.Fprintf(c.stdout, "%s is asleep: the session waits, and is made when %s wakes (glade start %s wakes it)\n", name, name, name)
	}
	return 0
}

func (c *cli) startOrStop(cmd, name string) int {
	id, ok := c.resolve(name)
	if !ok {
		return 1
	}
	body, ok := c.do("POST", leafPath(id, "/"+cmd), map[string]any{})
	if !ok {
		return 1
	}
	if c.asJSON {
		return c.printJSON(body)
	}
	fmt.Fprintf(c.stdout, "%s: %s\n", name, firstNonEmpty(str(obj(body)["state"]), cmd+" requested"))
	return 0
}

func (c *cli) rm(name string) int {
	id, ok := c.resolve(name)
	if !ok {
		return 1
	}
	body, ok := c.do("DELETE", leafPath(id, ""), nil)
	if !ok {
		return 1
	}
	if c.asJSON {
		return c.printJSON(body)
	}
	fmt.Fprintf(c.stdout, "removed %s\n", name)
	return 0
}

func (c *cli) sessions(name string) int {
	id, ok := c.resolve(name)
	if !ok {
		return 1
	}
	body, ok := c.do("GET", leafPath(id, "/sessions"), nil)
	if !ok {
		return 1
	}
	if c.asJSON {
		return c.printJSON(body)
	}

	tw := tabwriter.NewWriter(c.stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "SESSION\tLABEL\tCREATED")
	for _, s := range listOf(body) {
		fmt.Fprintf(tw, "%s\t%s\t%s\n", str(s["sessionId"]), str(s["label"]), str(s["createdAt"]))
	}
	tw.Flush()
	return 0
}

// do calls the API. On an error it prints why and reports false.
func (c *cli) do(method, path string, body any) (json.RawMessage, bool) {
	r, err := c.call(method, path, body)
	if err != nil {
		fmt.Fprintf(c.stderr, "glade: %v\n", err)
		return nil, false
	}
	if r.Status < 200 || r.Status > 299 {
		fmt.Fprintf(c.stderr, "glade: %s\n", apiErrorText(r))
		return nil, false
	}
	return r.Body, true
}

// resolve finds the ID of the caller's leaf with this name or ID.
func (c *cli) resolve(name string) (string, bool) {
	body, ok := c.do("GET", "/v1/leaves", nil)
	if !ok {
		return "", false
	}
	for _, l := range listOf(body) {
		if str(l["name"]) == name || str(l["id"]) == name {
			return str(l["id"]), true
		}
	}
	fmt.Fprintf(c.stderr, "glade: no leaf named %q\n", name)
	return "", false
}

func (c *cli) printJSON(body json.RawMessage) int {
	if len(body) == 0 {
		body = json.RawMessage("null")
	}
	var out bytes.Buffer
	if json.Indent(&out, body, "", "  ") != nil {
		out.Reset()
		out.Write(body)
	}
	fmt.Fprintln(c.stdout, out.String())
	return 0
}

func leafPath(id string, suffix string) string {
	return "/v1/leaves/" + url.PathEscape(id) + suffix
}

// leafTitle is "name (id)", or the ID alone when the name isn't known.
func leafTitle(name, id string) string {
	if name == "" {
		return id
	}
	return fmt.Sprintf("%s (%s)", name, id)
}

func apiErrorText(r apiReply) string {
	if r.Error != "" {
		return r.Error
	}
	b := obj(r.Body)
	msg := firstNonEmpty(str(b["message"]), str(b["error"]))
	if e, ok := b["error"].(map[string]any); ok {
		msg = firstNonEmpty(str(e["message"]), str(e["code"]))
	}
	if msg == "" {
		msg = strings.TrimSpace(string(r.Body))
	}
	return fmt.Sprintf("HTTP %d: %s", r.Status, msg)
}

func listOf(body json.RawMessage) []map[string]any {
	var arr []map[string]any
	json.Unmarshal(body, &arr)
	return arr
}

func obj(body json.RawMessage) map[string]any {
	var m map[string]any
	json.Unmarshal(body, &m)
	if m == nil {
		m = map[string]any{}
	}
	return m
}

func str(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case nil:
		return ""
	default:
		return fmt.Sprint(x)
	}
}

func firstNonEmpty(s ...string) string {
	for _, x := range s {
		if x != "" {
			return x
		}
	}
	return ""
}
