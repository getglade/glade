/**
 * The SSH front door. Stock Rex clients (the CLI and Rex.app) reach us as ssh://HOST:
 *   - exec `rex server status --json`: we answer with the gateway's status;
 *   - socket forwards (direct-streamlocal) and exec `rex -S <path> __internal dial-stdio`: each
 *     carries one HTTP/WebSocket connection, handed to the gateway with the caller's identity.
 * The socket path clients name is ignored (they cache stale ones); routing is by SSH key.
 */
import { createHash } from "node:crypto";
import ssh2 from "ssh2";
import type { Connection, ServerChannel } from "ssh2";
import type { Gateway } from "./gateway.ts";
import { callerOf, type Identity } from "./types.ts";
import { getLogger } from "@glade/log";

const log = getLogger("ssh");

const { Server, utils } = ssh2;
const STATUS_CMD = /^(?:\S*\/)?rex server status --json$/;
/**
 * With autostart on (the default), Rex wraps the probe:
 *   sh -c '[echo; ]case "${REX_AUTOSTART-}" in …) GODEBUG= <rex> server start --json;; *) GODEBUG= <rex> server status --json;; esac'
 * trying a few paths for <rex>. Rex.app 1.0.0 adds the leading `echo;` (a blank line that
 * separates the answer from login noise); the CLI 1.0.1 doesn't. Either branch gets our status.
 */
const WRAPPED_STATUS_CMD =
  /^sh -c '(echo; )?case "\$\{REX_AUTOSTART-\}" in .*\bserver (?:start|status) --json;;.*esac'$/;
const DIAL_STDIO_CMD = /^(?:\S*\/)?rex -S (\S+) __internal dial-stdio(?: --autostart=false)?$/;

/** Is `cmd` Rex's status probe? If so, whether the answer starts with a blank line. */
function statusProbe(cmd: string): { blankLine: boolean } | undefined {
  if (STATUS_CMD.test(cmd)) {
    return { blankLine: false };
  }
  const m = WRAPPED_STATUS_CMD.exec(cmd);
  return m ? { blankLine: !!m[1] } : undefined;
}

export interface SshOptions {
  host: string;
  port: number;
  hostKey: Buffer;
  /** How to describe this server to someone running plain `ssh` (e.g. the address to add in Rex). */
  address: string;
}

export function startSsh(gw: Gateway, opts: SshOptions): Promise<InstanceType<typeof Server>> {
  const server = new Server({ hostKeys: [opts.hostKey] }, (client: Connection) => {
    // Node leaves Nagle's algorithm on for accepted sockets. A keystroke is one small write, and with
    // Nagle on it waits for the previous write's ACK, which the client delays: about 40 ms a round trip.
    // ssh2 1.17's server Client has setNoDelay (lib/server.js); @types/ssh2 leaves it off Connection.
    (client as Connection & { setNoDelay(noDelay: boolean): void }).setNoDelay(true);
    let identity: Identity | undefined;

    client.on("authentication", (ctx) => {
      if (ctx.method !== "publickey") {
        ctx.reject(["publickey"]);
        return;
      }
      const key = utils.parseKey(ctx.key.data);
      if (key instanceof Error) {
        ctx.reject();
        return;
      }

      // A signature must come with the data it signs (ssh2 always provides it); never skip the check.
      if (ctx.signature) {
        const verified = !!ctx.blob && key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true;
        if (!verified) {
          ctx.reject();
          return;
        }
      }

      // Any valid key gets in: the key is who the caller is.
      if (ctx.signature) {
        identity = { fingerprint: fingerprint(ctx.key.data), user: ctx.username, algo: ctx.key.algo };
        log.debug("{sshUser} signed in with {key}", {
          sshUser: ctx.username,
          key: identity.fingerprint,
          algo: ctx.key.algo,
        });
      }
      ctx.accept();
    });

    client.on("ready", () => {
      const who = identity!;
      client.on("session", (acceptSession) => {
        const session = acceptSession();
        session.on("pty", (accept) => accept?.());
        session.on("env", (accept) => accept?.());
        session.on("exec", (accept, _reject, info) => {
          const channel = accept();
          exec(gw, who, info.command.trim(), channel).catch((error) => fail(channel, error));
        });
        session.on("shell", (accept) => {
          const channel = accept();
          banner(who, opts.address, channel);
        });
      });
      client.on("openssh.streamlocal", (accept) => {
        gw.acceptStream(accept(), who);
      });
      client.on("tcpip", (_accept, reject) => reject());
    });
    client.on("error", () => {}); // the CLI kills its tunnel after each command: ECONNRESET is normal
  });

  return new Promise((resolve) => {
    server.listen(opts.port, opts.host, () => resolve(server));
  });
}

function fingerprint(keyData: Buffer) {
  const digest = createHash("sha256").update(keyData).digest("base64");
  return "SHA256:" + digest.replace(/=+$/, "");
}

/** A handler failed (say, the database is down): tell the client and close the channel. */
function fail(channel: ServerChannel, error: unknown) {
  log.error("SSH request failed: {error}", { error });
  channel.stderr.write("Glade is having trouble right now. Try again in a moment.\n");
  channel.exit(1);
  channel.end();
}

async function exec(gw: Gateway, who: Identity, cmd: string, channel: ServerChannel) {
  const cmdLog = log.with({ sshUser: who.user, key: who.fingerprint });
  if (DIAL_STDIO_CMD.test(cmd)) {
    cmdLog.debug("Exec {command}: stdio stream", { command: cmd });
    return gw.acceptStream(channel, who);
  }
  const probe = statusProbe(cmd);
  if (probe) {
    cmdLog.debug("Exec {command}: status probe", { command: cmd });
    const serverStatus = await gw.serverStatus(callerOf(who));
    const status = {
      endpoint: `unix://${gw.server.virtualSocketPath}`,
      ...serverStatus,
      rex_version: gw.server.version.rex_version,
      started: false, // what `server start --json` says when the server was already running
    };
    const blankLine = probe.blankLine ? "\n" : "";
    channel.write(blankLine + JSON.stringify(status, null, 2) + "\n");
    channel.exit(0);
  } else {
    // Clients only run the commands above. Log the rest: a new client version may send a new form.
    cmdLog.warn("Unsupported exec {command}", { command: cmd });
    channel.stderr.write(`unsupported command: ${cmd}\n`);
    channel.exit(127);
  }
  channel.end();
}

/** Plain `ssh HOST`: say who you are and where to go next. */
function banner(who: Identity, address: string, channel: ServerChannel) {
  const lines = [
    "Glade · signed in with this key:",
    `  ${who.fingerprint}`,
    "",
    "Your leaves live in Rex. Add this host in the Rex app:",
    `  ${address}`,
    "or from a terminal:",
    `  rex -S ${address} ls`,
  ];
  const indented = lines.map((l) => (l ? `  ${l}` : ""));
  channel.write(["", ...indented, "", ""].join("\r\n"));
  channel.exit(0);
  channel.end();
}
