import { readFile } from "node:fs/promises";
import type { AgentConfig } from "./probe.ts";
import type { TarEntry } from "./tar.ts";

export const WELCOME_PROFILE = "etc/profile.d/90-glade-welcome.sh";
export const WELCOME_LINK = "usr/local/bin/welcome";
/** Where the agent has Rex listen (`GLADE_REX_SOCKET`): the server gives every leaf this socket. */
export const REX_SOCKET = "/run/glade/rex.sock";

/**
 * Sourced by login shells that read /etc/profile.d (sh, bash, dash, ash; zsh on Alpine and Fedora,
 * not on Debian or Ubuntu). It must never fail or slow a login: no `exit` or `return` (it runs inside
 * the login shell), every command guarded, and nothing at all without glade.
 */
export const WELCOME_PROFILE_SH = `# Glade: show the welcome screen once per person, in their first interactive shell on this leaf.
# Run \`welcome\` to see it again.
case $- in
*i*)
	glade_welcomed="\${XDG_CACHE_HOME:-$HOME/.cache}/glade-welcomed"
	if [ -x /usr/local/bin/glade ] && [ ! -e "$glade_welcomed" ]; then
		/usr/local/bin/glade welcome 2>/dev/null || :
		mkdir -p "\${glade_welcomed%/*}" 2>/dev/null && : >"$glade_welcomed" 2>/dev/null || :
	fi
	unset glade_welcomed
	;;
esac
`;

export const REX_WRAPPER = "usr/local/bin/rex";

/**
 * `rex` on PATH: Rex's CLI, talking to this leaf's Rex server. Rex sets REX_BLOCK in the terminals
 * it opens but not REX_SERVER, so without this a `rex` in a leaf's pane looks for a personal server
 * under ~/.local/state/rex and starts one. An explicit -S or REX_SERVER still wins: Rex takes -S over
 * REX_SERVER, and this only sets REX_SERVER when it is unset or empty.
 */
export const REX_WRAPPER_SH = `#!/bin/sh
# Glade: Rex's CLI, talking to this leaf's Rex server unless -S or REX_SERVER names another.
: "\${REX_SERVER:=unix://${REX_SOCKET}}"
export REX_SERVER
exec /opt/glade/rex/rex "$@"
`;

export async function gladeTree(opts: {
  agentPath: string;
  rexPath: string;
  config?: AgentConfig;
  welcome?: boolean;
}): Promise<TarEntry[]> {
  const agent = await readFile(opts.agentPath);
  const rex = await readFile(opts.rexPath);
  const entries: TarEntry[] = [
    { type: "dir", path: "opt", mode: 0o755 },
    { type: "dir", path: "opt/glade", mode: 0o755 },
    { type: "dir", path: "opt/glade/bin", mode: 0o755 },
    { type: "file", path: "opt/glade/bin/glade-agent", mode: 0o755, data: agent },
    { type: "dir", path: "opt/glade/rex", mode: 0o755 },
    { type: "file", path: "opt/glade/rex/rex", mode: 0o755, data: rex },
    { type: "dir", path: "usr", mode: 0o755 },
    { type: "dir", path: "usr/local", mode: 0o755 },
    { type: "dir", path: "usr/local/bin", mode: 0o755 },
    { type: "file", path: REX_WRAPPER, mode: 0o755, data: Buffer.from(REX_WRAPPER_SH) },
  ];

  if (opts.config) {
    const data = Buffer.from(`${JSON.stringify(opts.config)}\n`);
    entries.push({ type: "file", path: "opt/glade/agent.json", mode: 0o644, data });
  }

  if (opts.welcome !== false) {
    entries.push(
      { type: "dir", path: "etc", mode: 0o755 },
      { type: "dir", path: "etc/profile.d", mode: 0o755 },
      { type: "file", path: WELCOME_PROFILE, mode: 0o644, data: Buffer.from(WELCOME_PROFILE_SH) },
    );
  }
  return entries;
}
