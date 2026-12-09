import type { Evidence, Principal } from "@glade/core";
import { factory } from "./app.ts";

/**
 * Who calls, before any extension has a say. A leaf is the leaf the core vouches for. With no API
 * middleware the core answers for everyone else, and it is open: a Rex client is the owner its key
 * names, and whoever reaches the HTTP listener is the operator. With middleware, saying who a
 * caller is becomes the extensions' job, and the core says nothing.
 */
export function openingPrincipal(extensionsDecide: boolean) {
  return factory.createMiddleware(async (c, next) => {
    const evidence = c.env.evidence;
    c.set("evidence", evidence);
    c.set("principal", firstPrincipal(evidence, extensionsDecide));
    await next();
  });
}

function firstPrincipal(evidence: Evidence, extensionsDecide: boolean): Principal | undefined {
  if (evidence.via === "leaf") {
    return leafPrincipal(evidence);
  }
  if (extensionsDecide) {
    return undefined;
  }
  if (evidence.via === "ssh") {
    return { kind: "owner", owner: evidence.key.fingerprint };
  }
  return { kind: "operator" };
}

function leafPrincipal(evidence: Extract<Evidence, { via: "leaf" }>): Principal {
  return { kind: "leaf", owner: evidence.owner, leafId: evidence.leafId };
}

/**
 * Runs after the extensions' middleware, before any route. A leaf stays the leaf it is, whatever a
 * middleware set. What a middleware set for anyone else has to be a principal that caller can be.
 */
export const settledPrincipal = factory.createMiddleware(async (c, next) => {
  const evidence = c.env.evidence;
  if (evidence.via === "leaf") {
    c.set("principal", leafPrincipal(evidence));
  } else {
    checkPrincipal(c.var.principal, evidence.via);
  }
  await next();
});

function checkPrincipal(principal: Principal | undefined, via: "http" | "ssh"): void {
  if (principal === undefined) {
    return;
  }

  const kind: unknown = principal.kind;
  if (kind === "owner") {
    const owner: unknown = (principal as { owner?: unknown }).owner;
    if (typeof owner !== "string" || owner === "") {
      throw new Error("an extension's middleware set an owner principal with no owner");
    }
    return;
  }
  if (kind === "operator" && via === "http") {
    return;
  }
  throw new Error(`an extension's middleware set a "${String(kind)}" principal for a caller over ${via}`);
}
