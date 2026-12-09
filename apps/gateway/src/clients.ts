/** What the registry needs from a client connection. */
export interface ConnectedClient {
  readonly clientId: string;
  readonly fingerprint: string;
  owner(): string;
  ownerIs(owner: string): void;
  /** Asks the server who the connection's key is now. */
  recheck(): void;
  sessionCreated(session: { session_id: string; label: string }, leafId: string): void;
  sessionDestroyed(sessionId: string, leafId: string): void;
  disconnect(reason: string): void;
}

export class Clients {
  private byKey = new Map<string, Set<ConnectedClient>>();

  add(c: ConnectedClient) {
    let set = this.byKey.get(c.fingerprint);
    if (!set) {
      set = new Set();
      this.byKey.set(c.fingerprint, set);
    }
    set.add(c);
  }

  remove(c: ConnectedClient) {
    this.byKey.get(c.fingerprint)?.delete(c);
  }

  sessionCreated(
    owner: string,
    session: { session_id: string; label: string },
    leafId: string,
    except?: string,
  ) {
    for (const c of this.forOwner(owner)) {
      if (c.clientId !== except) {
        c.sessionCreated(session, leafId);
      }
    }
  }

  sessionDestroyed(owner: string, sessionId: string, leafId: string) {
    for (const c of this.forOwner(owner)) {
      c.sessionDestroyed(sessionId, leafId);
    }
  }

  /** The server now says the key is another owner: its open connections follow. */
  keyOwner(fingerprint: string, owner: string) {
    for (const c of this.byKey.get(fingerprint) ?? []) {
      c.ownerIs(owner);
    }
  }

  keyChanged(fingerprint: string) {
    for (const c of [...(this.byKey.get(fingerprint) ?? [])]) {
      c.recheck();
    }
  }

  private *forOwner(owner: string) {
    for (const set of this.byKey.values()) {
      for (const c of set) {
        if (c.owner() === owner) {
          yield c;
        }
      }
    }
  }
}
