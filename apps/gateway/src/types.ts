import type { Caller } from "@glade/protocol/internal";

/** Who is on the other end of a connection, as the SSH front door established it. */
export interface Identity {
  /** SHA256 fingerprint of the SSH public key that signed in. */
  fingerprint: string;
  /** The SSH user name the client sent. Means nothing for auth; shown in logs. */
  user: string;
  /** Key algorithm, such as ssh-ed25519. */
  algo: string;
}

/** An identity plus what the server says it is: the owner whose leaves and sessions it sees. */
export interface Principal {
  identity: Identity;
  owner: string;
}

/** The key as the server is told of it; with `owner`, who the gateway last heard it is. */
export function callerOf(identity: Identity, owner?: string): Caller {
  const caller: Caller = { fingerprint: identity.fingerprint, algo: identity.algo };
  if (owner !== undefined) {
    caller.owner = owner;
  }
  return caller;
}

/** Log context saying who acted: their key and SSH user. Use with logger.with(). */
export function principalContext(p: Principal): Record<string, string> {
  return { key: p.identity.fingerprint, sshUser: p.identity.user };
}

export interface ServerInfo {
  /** `rex version --json` of the Rex the machines run. */
  version: Record<string, unknown>;
  apiRevision: number;
  instanceId: string;
  hostId: string;
  startedAt: string;
  /** The made-up socket path clients are told to forward to. Routing never uses it. */
  virtualSocketPath: string;
}
