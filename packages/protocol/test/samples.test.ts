import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hostnameLabel, readWire, wireKinds, type WireKind } from "../src/agent.ts";

type ByKind = Partial<Record<WireKind, Record<string, unknown>[]>>;

interface Samples {
  valid: ByKind;
  extraFields: ByKind;
  unknownType: ByKind;
  invalid: ByKind;
  hostnames: { name: string; hostname: string }[];
}

const samplesFile = new URL("../schema/samples.json", import.meta.url);
const samples = JSON.parse(readFileSync(samplesFile, "utf8")) as Samples;

function each(group: ByKind): [WireKind, Record<string, unknown>][] {
  const all: [WireKind, Record<string, unknown>][] = [];
  for (const [kind, list] of Object.entries(group)) {
    for (const sample of list ?? []) {
      all.push([kind as WireKind, sample]);
    }
  }
  return all;
}

describe("wire samples (zod)", () => {
  it("has a valid sample of every message", () => {
    const seen = new Set(each(samples.valid).map(([kind, m]) => `${kind}:${m.t ?? ""}`));

    for (const [kind, schema] of Object.entries(wireKinds)) {
      const options = "options" in schema ? schema.options : [schema];
      for (const option of options) {
        const t = "t" in option.shape ? option.shape.t.value : "";
        assert.ok(seen.has(`${kind}:${t}`), `no valid sample of ${kind} ${t}`);
      }
    }
  });

  it("accepts every valid sample as it is", () => {
    for (const [kind, sample] of each(samples.valid)) {
      const r = readWire(kind, sample);
      if (r.kind !== "message") {
        assert.fail(`${kind} ${JSON.stringify(sample)} was read as ${r.kind}`);
      }

      assert.deepEqual(r.message, sample);
    }
  });

  it("accepts a known message with fields it doesn't know, and drops them", () => {
    for (const [kind, sample] of each(samples.extraFields)) {
      const r = readWire(kind, sample);
      if (r.kind !== "message") {
        assert.fail(`${kind} ${JSON.stringify(sample)} was read as ${r.kind}`);
      }

      const read = r.message as Record<string, unknown>;
      const dropped = Object.keys(sample).filter((key) => !(key in read));
      assert.ok(dropped.length > 0, `${JSON.stringify(sample)} kept its unknown fields`);
    }
  });

  it("reads an unknown `t` as unknown, to be ignored", () => {
    for (const [kind, sample] of each(samples.unknownType)) {
      const r = readWire(kind, sample);
      assert.deepEqual(r, { kind: "unknown", t: sample.t }, `${kind} ${JSON.stringify(sample)}`);
    }
  });

  it("refuses every invalid sample", () => {
    for (const [kind, sample] of each(samples.invalid)) {
      const r = readWire(kind, sample);
      assert.equal(r.kind, "invalid", `${kind} ${JSON.stringify(sample)} was read as ${r.kind}`);
    }
  });
});

describe("hostnameLabel", () => {
  it("makes each sample name its hostname label", () => {
    for (const { name, hostname } of samples.hostnames) {
      assert.equal(hostnameLabel(name), hostname, `name ${JSON.stringify(name)}`);
    }
  });

  it("gives a valid label for any name, and leaves a label as it is", () => {
    for (const { name } of samples.hostnames) {
      const label = hostnameLabel(name);
      assert.match(label, /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/);
      assert.equal(hostnameLabel(label), label);
    }
  });
});
