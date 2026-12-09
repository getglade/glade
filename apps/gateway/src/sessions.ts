import { RexClient } from "@glade/protocol";
import type { LeafView } from "@glade/protocol/internal";
import type { Gateway } from "./gateway.ts";

const SHELL_FLAVOR = "com.superlogical.terminal.shell";

/**
 * A new session's windows, with each terminal that would start a shell running the image's program
 * instead: started directly, with no shell around it (Rex's `shell: "none"`), as `docker run`
 * starts it. A terminal given a command of its own keeps it, as `docker run image <command>` does.
 * With no program, terminals keep Rex's default, the user's shell. With no windows, the session
 * gets one terminal.
 */
export function withProgram(windows: unknown, program: string[] | undefined): unknown[] {
  const asked = Array.isArray(windows) ? windows : [{ layout: { block: { flavor: SHELL_FLAVOR } } }];
  if (!program) {
    return asked;
  }
  return asked.map((w) => runsProgram(w, program));
}

function runsProgram(value: unknown, program: string[]): unknown {
  if (Array.isArray(value)) {
    return value.map((v) => runsProgram(v, program));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }

  const node = value as Record<string, unknown>;
  if (node.flavor === SHELL_FLAVOR) {
    const options = (node.options ?? {}) as Record<string, unknown>;
    if (options.command !== undefined || options.args !== undefined) {
      return node;
    }
    return { ...node, options: { ...options, shell: "none", command: program } };
  }
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, runsProgram(v, program)]));
}

/**
 * Creates a session on a running leaf's Rex for the server (a session the API asked for, or one
 * waiting for the leaf to wake), which names it, and labels it when no label is given.
 */
export async function createOnRex(
  gw: Gateway,
  leaf: LeafView,
  label?: string,
): Promise<{ sessionId: string; label: string }> {
  const c = await systemClient(gw, leaf);
  try {
    const r = await c.request("session.create", {
      ...(label ? { label } : {}),
      initial_windows: withProgram(undefined, leaf.program),
    });
    if (r.error || !r.payload?.session_id) {
      throw new Error(r.error?.message ?? "session.create returned no session");
    }
    const sessionId: string = r.payload.session_id;
    if (label) {
      return { sessionId, label };
    }

    const list = await c.request("session.list", {});
    const created = list.payload?.sessions?.find((s: any) => s.session_id === sessionId);
    return { sessionId, label: created?.label ?? "" };
  } finally {
    c.close();
  }
}

/** The IDs of the sessions a running leaf's Rex has, for the server. */
export async function sessionsOnRex(gw: Gateway, leaf: LeafView): Promise<string[]> {
  const c = await systemClient(gw, leaf);
  try {
    const list = await c.request("session.list", {});
    if (list.error) {
      throw new Error(list.error.message ?? "session.list failed");
    }

    const sessions: { session_id: string }[] = list.payload?.sessions ?? [];
    return sessions.map((s) => s.session_id);
  } finally {
    c.close();
  }
}

async function systemClient(gw: Gateway, leaf: LeafView): Promise<RexClient> {
  gw.idle.acquire(leaf.id);
  try {
    const ws = await gw.connector.openAwake(leaf, "/api/control", ["rex.control.v1"]);
    const c = await RexClient.connect(ws, {
      api_revision: gw.server.apiRevision,
      client: { kind: "other", name: "glade-gateway" },
    });
    const close = c.close.bind(c);
    c.close = () => {
      close();
      gw.idle.release(leaf.id);
    };
    return c;
  } catch (e) {
    gw.idle.release(leaf.id);
    throw e;
  }
}
