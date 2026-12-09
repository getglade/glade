import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Harness } from "./harness.ts";

/** How many wrong tokens one address may try in a minute before the gateway stops answering them. */
const FAILURES_ALLOWED = 20;

describe("dial-home authentication", { concurrency: false }, () => {
  let h: Harness;

  before(async () => {
    h = await Harness.start({});
  });
  after(async () => {
    await h?.stop();
  });

  it("refuses unknown tokens, then limits attempts per address", async () => {
    for (let attempt = 1; attempt <= FAILURES_ALLOWED; attempt++) {
      assert.equal(await h.dialAgent(`nope-${attempt}`), 401, `attempt ${attempt}`);
    }

    assert.equal(await h.dialAgent("one-too-many"), 429);
  });
});
