/**
 * Its config names a folder of flag files, which a test in another process writes: a leaf's boot
 * hook fails while `<flags>/fail-boot-<leaf id>` exists.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineExtension } from "@glade/core";

function flagsFolder(config: unknown): string {
  const flags = (config as { flags?: unknown }).flags;
  if (typeof flags !== "string" || flags === "") {
    throw new Error("the e2e extension needs config.flags: the folder of its flag files");
  }
  return flags;
}

export function failBootFlag(flags: string, leafId: string): string {
  return join(flags, `fail-boot-${leafId}`);
}

const extension = defineExtension("e2e", (glade) => {
  const flags = flagsFolder(glade.config);

  glade.on("leaf.start", async (c) => {
    glade.log.info("Saw leaf.start", { leafId: c.input.leaf.id, reason: c.input.reason });
  });
  glade.on("session.create", async (c) => {
    glade.log.info("Saw session.create", { caller: c.input.principal.owner, label: c.input.label ?? "" });
  });
  glade.leaf.credentials("e2e-boot", (leaf) => {
    return { leaf: leaf.id, fail: existsSync(failBootFlag(flags, leaf.id)) };
  });
  glade.leaf.credentials("bucket", (leaf) => ({
    bucket: "e2e-bucket",
    leaf: leaf.id,
    owner: leaf.owner,
  }));

  const asOwner = (owner: string) => ({ kind: "owner" as const, owner });
  const routes = glade.routesFor("operator");
  routes.post("/owners/:owner/leaves", async (c) => {
    const { name } = (await c.req.json()) as { name: string };
    const leaf = await c.var.core.leaves.create(asOwner(c.req.param("owner")), { name });
    return c.json(leaf, 201);
  });
  routes.post("/owners/:owner/leaves/:id/start", async (c) => {
    const leaf = await c.var.core.leaves.start(asOwner(c.req.param("owner")), c.req.param("id"));
    return c.json(leaf, 200);
  });
  routes.delete("/owners/:owner/leaves/:id", async (c) => {
    await c.var.core.leaves.destroy(asOwner(c.req.param("owner")), c.req.param("id"));
    return c.body(null, 204);
  });
});

export default extension;
