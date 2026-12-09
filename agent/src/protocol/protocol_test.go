package protocol

import (
	"bytes"
	"encoding/json"
	"os"
	"reflect"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

const (
	samplesFile = "../../../packages/protocol/schema/samples.json"
	schemaFile  = "../../../packages/protocol/schema/agent.json"
	schemaID    = "https://glade.dev/schema/agent.json"
)

type byKind map[string][]json.RawMessage

type samples struct {
	Valid       byKind `json:"valid"`
	ExtraFields byKind `json:"extraFields"`
	UnknownType byKind `json:"unknownType"`
	Invalid     byKind `json:"invalid"`
}

func decodeInto[T any](line []byte) (any, error) {
	msg := new(T)
	err := json.Unmarshal(line, msg)
	return msg, err
}

// The agent writes stream replies and never reads one, so decode.go has no table for them.
var streamReplies = kind{
	"stream.ok":    func() any { return &StreamOK{} },
	"stream.error": func() any { return &StreamError{} },
}

var decoders = map[string]func([]byte) (any, error){
	"Preamble":              preambles.decode,
	"StreamReply":           streamReplies.decode,
	"AgentMessage":          agentMessages.decode,
	"GatewayMessage":        gatewayMessages.decode,
	"LocalRequest":          localRequests.decode,
	"LocalCredentialsReply": decodeInto[LocalCredentialsReply],
	"LocalApiReply":         decodeInto[LocalAPIReply],
}

var kinds = map[string]kind{
	"Preamble":       preambles,
	"StreamReply":    streamReplies,
	"AgentMessage":   agentMessages,
	"GatewayMessage": gatewayMessages,
	"LocalRequest":   localRequests,
}

func loadSamples(t *testing.T) samples {
	t.Helper()
	data, err := os.ReadFile(samplesFile)
	if err != nil {
		t.Fatal(err)
	}

	var s samples
	if err := json.Unmarshal(data, &s); err != nil {
		t.Fatal(err)
	}
	return s
}

func schemaFor(t *testing.T, kind string) *jsonschema.Schema {
	t.Helper()
	f, err := os.Open(schemaFile)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()

	doc, err := jsonschema.UnmarshalJSON(f)
	if err != nil {
		t.Fatal(err)
	}

	c := jsonschema.NewCompiler()
	if err := c.AddResource(schemaID, doc); err != nil {
		t.Fatal(err)
	}
	s, err := c.Compile(schemaID + "#/$defs/" + kind)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func validate(t *testing.T, s *jsonschema.Schema, line []byte) error {
	t.Helper()
	v, err := jsonschema.UnmarshalJSON(bytes.NewReader(line))
	if err != nil {
		t.Fatal(err)
	}
	return s.Validate(v)
}

func sameJSON(t *testing.T, a, b []byte) bool {
	t.Helper()
	var x, y any
	if err := json.Unmarshal(a, &x); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &y); err != nil {
		t.Fatal(err)
	}
	return reflect.DeepEqual(x, y)
}

func TestSamplesCoverEveryMessage(t *testing.T) {
	s := loadSamples(t)

	for name := range s.Valid {
		if decoders[name] == nil {
			t.Errorf("samples.json has kind %s, which Go has no decoder for", name)
		}
	}
	for name := range decoders {
		if len(s.Valid[name]) == 0 {
			t.Errorf("no valid sample of %s", name)
		}
	}

	for name, k := range kinds {
		seen := map[string]bool{}
		for _, raw := range s.Valid[name] {
			var head struct {
				T string `json:"t"`
			}
			json.Unmarshal(raw, &head)
			seen[head.T] = true
		}
		for msgType := range k {
			if !seen[msgType] {
				t.Errorf("no valid sample of %s %q", name, msgType)
			}
		}
	}
}

func TestValidRoundTrip(t *testing.T) {
	for name, list := range loadSamples(t).Valid {
		schema := schemaFor(t, name)

		for _, raw := range list {
			msg, err := decoders[name](raw)
			if err != nil {
				t.Errorf("%s %s: %v", name, raw, err)
				continue
			}

			out, err := json.Marshal(msg)
			if err != nil {
				t.Fatal(err)
			}
			if !sameJSON(t, raw, out) {
				t.Errorf("%s: the round trip changed it:\n in: %s\nout: %s", name, raw, out)
			}
			if err := validate(t, schema, out); err != nil {
				t.Errorf("%s: the schema refuses what Go encodes, %s: %v", name, out, err)
			}
		}
	}
}

func TestExtraFieldsAccepted(t *testing.T) {
	for name, list := range loadSamples(t).ExtraFields {
		schema := schemaFor(t, name)

		for _, raw := range list {
			if _, err := decoders[name](raw); err != nil {
				t.Errorf("%s %s: %v", name, raw, err)
			}
			if err := validate(t, schema, raw); err != nil {
				t.Errorf("%s: the schema refuses extra fields, %s: %v", name, raw, err)
			}
		}
	}
}

func TestUnknownTypeIgnored(t *testing.T) {
	for name, list := range loadSamples(t).UnknownType {
		for _, raw := range list {
			_, err := decoders[name](raw)
			if !IsUnknownType(err) {
				t.Errorf("%s %s: got %v, want an UnknownTypeError", name, raw, err)
			}
		}
	}
}

func TestInvalidRefused(t *testing.T) {
	for name, list := range loadSamples(t).Invalid {
		schema := schemaFor(t, name)

		for _, raw := range list {
			_, err := decoders[name](raw)
			if err == nil || IsUnknownType(err) {
				t.Errorf("%s %s: got %v, want a decode error", name, raw, err)
			}
			if validate(t, schema, raw) == nil {
				t.Errorf("%s %s: the schema accepts it", name, raw)
			}
		}
	}
}

func TestEncodeAgentMessage(t *testing.T) {
	good := &Pong{T: "pong", ID: "1"}
	if _, err := EncodeAgentMessage(good); err != nil {
		t.Errorf("a pong: %v", err)
	}

	refused := map[string]any{
		"a mistyped t":        &Pong{T: "pnog", ID: "1"},
		"a gateway message":   &Ping{T: "ping", ID: "1"},
		"a bad enum":          &Hello{T: "hello", State: "sleeping"},
		"a missing t":         &Ready{},
		"another message's t": &Ready{T: "pong"},
	}
	for what, msg := range refused {
		if line, err := EncodeAgentMessage(msg); err == nil {
			t.Errorf("%s: encoded %s, want an error", what, line)
		}
	}
}
