import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type Arch = "amd64" | "arm64";

/** The real glade-agent built for an arch (agent/build.sh, which `pnpm test:docker` runs first). */
export function agentBinary(arch: Arch): string {
  const path = fileURLToPath(new URL(`../../../../../agent/dist/glade-agent-linux-${arch}`, import.meta.url));
  if (!existsSync(path)) {
    throw new Error(`${path} isn't built: run \`sh agent/build.sh\` (pnpm test:docker does)`);
  }
  return path;
}
