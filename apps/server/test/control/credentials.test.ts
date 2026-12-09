// The gateway's agent.credentials call, against a Control whose store and extension host are stand-ins:
// no database, no providers.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ExtensionHost, ImageService } from "@glade/core";
import type { Providers } from "@glade/providers";
import type { LeafState } from "@glade/protocol/internal";
import { Control, type HostedApi } from "../../src/control/control.ts";
import type { LeafRecord, Store } from "../../src/store/index.ts";

const OWNER = "user_1";

/** A Control whose store holds one leaf, in `state`, and whose extensions answer every credentials call. */
function controlWithLeaf(state: LeafState): { control: Control; asked: string[] } {
  const leaf = { id: "leaf_1", owner: OWNER, name: "work", state } as LeafRecord;
  const store = {
    async leaf(id: string) {
      if (id === leaf.id) {
        return leaf;
      }
      return undefined;
    },
  } as unknown as Store;

  const asked: string[] = [];
  const extensions = {
    async credentials(name: string, of: { id: string; owner: string }) {
      asked.push(`${name} ${of.id} ${of.owner}`);
      return { ok: true as const, value: { token: "t" } };
    },
  } as unknown as ExtensionHost;

  const control = new Control({
    store,
    providers: {} as Providers,
    extensions,
    images: {} as ImageService,
    agentUrl: "ws://127.0.0.1:0",
    listen: { api: { host: "127.0.0.1", port: 0 }, internal: { host: "127.0.0.1", port: 0 } },
    internalToken: "token",
    api: () => ({}) as HostedApi,
  });
  return { control, asked };
}

function credentials(control: Control, leafId: string) {
  const calls = control["gatewayCalls"]();
  return calls["agent.credentials"]({ leafId, name: "storage" });
}

describe("agent.credentials", () => {
  for (const state of ["starting", "running", "stopping"] as const) {
    test(`answers for a ${state} leaf`, async () => {
      const { control, asked } = controlWithLeaf(state);
      const answer = await credentials(control, "leaf_1");
      assert.deepEqual(answer, { ok: true, value: { token: "t" } });
      assert.deepEqual(asked, [`storage leaf_1 ${OWNER}`]);
    });
  }

  for (const state of ["creating", "stopped", "error"] as const) {
    test(`refuses a ${state} leaf`, async () => {
      const { control, asked } = controlWithLeaf(state);
      const answer = await credentials(control, "leaf_1");
      assert.deepEqual(answer, { ok: false, error: "no such leaf" });
      assert.deepEqual(asked, []);
    });
  }

  test("refuses a leaf it has no record of", async () => {
    const { control, asked } = controlWithLeaf("running");
    const answer = await credentials(control, "leaf_2");
    assert.deepEqual(answer, { ok: false, error: "no such leaf" });
    assert.deepEqual(asked, []);
  });
});
