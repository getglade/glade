package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

type apiCall struct {
	Method string
	Path   string
	Body   string
}

// fakeAPI answers each "METHOD path" from its table, and records the calls.
type fakeAPI struct {
	answers map[string]apiReply
	calls   []apiCall
}

func (f *fakeAPI) call(method, path string, body any) (apiReply, error) {
	sent := ""
	if body != nil {
		raw, _ := json.Marshal(body)
		sent = string(raw)
	}
	f.calls = append(f.calls, apiCall{method, path, sent})

	answer, ok := f.answers[method+" "+path]
	if !ok {
		return apiReply{Status: 404, Body: json.RawMessage(`{"error":{"code":"not_found","message":"No such route."}}`)}, nil
	}
	return answer, nil
}

func reply(status int, body string) apiReply {
	return apiReply{Status: status, Body: json.RawMessage(body)}
}

const twoLeaves = `[
	{"id":"leaf_1","name":"main","state":"running","provider":"docker"},
	{"id":"leaf_2","name":"other","state":"stopped","provider":"docker"}
]`

func runFake(t *testing.T, api *fakeAPI, args ...string) (code int, stdout, stderr string) {
	t.Helper()
	var out, errOut bytes.Buffer
	c := &cli{call: api.call, stdout: &out, stderr: &errOut}
	code = c.run(args)
	return code, out.String(), errOut.String()
}

func TestCLIHelpListsEveryCommand(t *testing.T) {
	code, out, _ := runFake(t, &fakeAPI{}, "help")
	if code != 0 {
		t.Fatalf("help exited %d", code)
	}
	for _, cmd := range []string{"whoami", "ls", "new <name>", "open <leaf> [label]", "start <leaf>", "stop <leaf>", "rm <leaf>", "sessions <leaf>", "welcome", "--json"} {
		if !strings.Contains(out, cmd) {
			t.Errorf("help doesn't mention %q:\n%s", cmd, out)
		}
	}

	_, flagOut, _ := runFake(t, &fakeAPI{}, "open", "--help")
	if flagOut != cliHelp {
		t.Errorf("--help printed %q", flagOut)
	}
}

func TestCLIWhoamiShowsTheLeafAndItsOwner(t *testing.T) {
	me := `{"kind":"leaf","owner":"SHA256:abc","leafId":"leaf_1","leafName":"main"}`
	api := &fakeAPI{answers: map[string]apiReply{"GET /v1/me": reply(200, me)}}

	code, out, _ := runFake(t, api, "whoami")
	if code != 0 {
		t.Fatalf("whoami exited %d", code)
	}
	want := "leaf   main (leaf_1)\nowner  SHA256:abc\n"
	if out != want {
		t.Errorf("whoami printed %q, want %q", out, want)
	}

	_, out, _ = runFake(t, api, "--json", "whoami")
	var got map[string]any
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("--json whoami printed %q: %v", out, err)
	}
	if got["leafId"] != "leaf_1" || got["leafName"] != "main" || got["owner"] != "SHA256:abc" {
		t.Errorf("--json whoami printed %v", got)
	}
}

func TestCLIWhoamiWithoutTheLeafsName(t *testing.T) {
	me := `{"kind":"leaf","owner":"SHA256:abc","leafId":"leaf_1"}`
	api := &fakeAPI{answers: map[string]apiReply{"GET /v1/me": reply(200, me)}}

	_, out, _ := runFake(t, api, "whoami")
	if out != "leaf   leaf_1\nowner  SHA256:abc\n" {
		t.Errorf("whoami printed %q", out)
	}
}

func TestCLINewCreatesThenStarts(t *testing.T) {
	api := &fakeAPI{answers: map[string]apiReply{
		"POST /v1/leaves":              reply(201, `{"id":"leaf_9","name":"box","state":"creating"}`),
		"POST /v1/leaves/leaf_9/start": reply(200, `{"id":"leaf_9","name":"box","state":"running"}`),
	}}

	code, out, errOut := runFake(t, api, "new", "box")
	if code != 0 {
		t.Fatalf("new exited %d: %s", code, errOut)
	}
	if out != "created box (leaf_9)\nbox: running\n" {
		t.Errorf("new printed %q", out)
	}
	want := []apiCall{
		{"POST", "/v1/leaves", `{"name":"box"}`},
		{"POST", "/v1/leaves/leaf_9/start", `{}`},
	}
	if !sameCalls(api.calls, want) {
		t.Errorf("new called %v, want %v", api.calls, want)
	}

	_, out, _ = runFake(t, api, "--json", "new", "box")
	if !strings.Contains(out, `"state": "running"`) || strings.Contains(out, "created") {
		t.Errorf("--json new printed %q, want the started leaf only", out)
	}
}

func TestCLINewKeepsALeafThatDoesntStart(t *testing.T) {
	api := &fakeAPI{answers: map[string]apiReply{
		"POST /v1/leaves":              reply(201, `{"id":"leaf_9","name":"box","state":"creating"}`),
		"POST /v1/leaves/leaf_9/start": reply(502, `{"error":{"code":"provider_error","message":"no capacity"}}`),
	}}

	code, out, errOut := runFake(t, api, "new", "box")
	if code != 1 {
		t.Fatalf("new exited %d, want 1", code)
	}
	if out != "created box (leaf_9)\n" {
		t.Errorf("new printed %q", out)
	}
	if !strings.Contains(errOut, "HTTP 502: no capacity") || !strings.Contains(errOut, "box was created but didn't start") {
		t.Errorf("new's error is %q", errOut)
	}
	for _, call := range api.calls {
		if call.Method == "DELETE" {
			t.Errorf("new deleted the leaf it couldn't start: %v", api.calls)
		}
	}

	code, out, _ = runFake(t, api, "--json", "new", "box")
	if code != 1 || !strings.Contains(out, `"id": "leaf_9"`) {
		t.Errorf("--json new exited %d and printed %q, want the created leaf", code, out)
	}
}

func TestCLINewStopsWhenTheCreateFails(t *testing.T) {
	api := &fakeAPI{answers: map[string]apiReply{
		"POST /v1/leaves": reply(400, `{"error":{"code":"bad_request","message":"body: name: bad"}}`),
	}}

	code, _, errOut := runFake(t, api, "new", "bad/name")
	if code != 1 || errOut != "glade: HTTP 400: body: name: bad\n" {
		t.Errorf("new exited %d with %q", code, errOut)
	}
	if len(api.calls) != 1 {
		t.Errorf("new went on after a failed create: %v", api.calls)
	}
}

func TestCLIOpenOpensASessionOnALeaf(t *testing.T) {
	session := `{"sessionId":"session:1","leafId":"leaf_1","label":"build","waiting":false,"createdAt":"2026-01-01T00:00:00Z"}`
	api := &fakeAPI{answers: map[string]apiReply{
		"GET /v1/leaves":                  reply(200, twoLeaves),
		"POST /v1/leaves/leaf_1/sessions": reply(201, session),
	}}

	code, out, errOut := runFake(t, api, "open", "main", "build")
	if code != 0 {
		t.Fatalf("open exited %d: %s", code, errOut)
	}
	if out != "opened session build on main (session:1)\n" {
		t.Errorf("open printed %q", out)
	}
	last := api.calls[len(api.calls)-1]
	if last != (apiCall{"POST", "/v1/leaves/leaf_1/sessions", `{"label":"build"}`}) {
		t.Errorf("open called %v", last)
	}

	runFake(t, api, "open", "leaf_1")
	last = api.calls[len(api.calls)-1]
	if last.Body != `{}` {
		t.Errorf("open without a label sent %s", last.Body)
	}
}

func TestCLIOpenSaysASleepingLeafsSessionWaits(t *testing.T) {
	session := `{"sessionId":"session:2","leafId":"leaf_2","label":"","waiting":true,"createdAt":"2026-01-01T00:00:00Z"}`
	api := &fakeAPI{answers: map[string]apiReply{
		"GET /v1/leaves":                  reply(200, twoLeaves),
		"POST /v1/leaves/leaf_2/sessions": reply(201, session),
	}}

	code, out, _ := runFake(t, api, "open", "other")
	if code != 0 {
		t.Fatalf("open exited %d", code)
	}
	want := "opened a session on other (session:2)\n" +
		"other is asleep: the session waits, and is made when other wakes (glade start other wakes it)\n"
	if out != want {
		t.Errorf("open printed %q, want %q", out, want)
	}
}

func TestCLIOpenNeedsAKnownLeaf(t *testing.T) {
	api := &fakeAPI{answers: map[string]apiReply{"GET /v1/leaves": reply(200, twoLeaves)}}

	code, _, errOut := runFake(t, api, "open", "nope")
	if code != 1 || errOut != "glade: no leaf named \"nope\"\n" {
		t.Errorf("open exited %d with %q", code, errOut)
	}

	code, _, errOut = runFake(t, api, "open")
	if code != 2 || errOut != "usage: glade open <leaf> [label]\n" {
		t.Errorf("open with no leaf exited %d with %q", code, errOut)
	}
}

func sameCalls(got, want []apiCall) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}
