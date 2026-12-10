// The config of the glade image (docker/Dockerfile). Everything that changes between installs comes
// from the environment, which install.sh writes to .env next to compose.yaml. To change more than
// that, mount your own config and point GLADE_CONFIG at it.
import { networkInterfaces } from "node:os";
import { defineConfig } from "@glade/config";

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
}

// The SSH and API listeners take this container's own address, so Docker's published ports
// (compose.yaml) decide who reaches them. Inside, the internal API and the agent listener stay on
// loopback.
function containerAddress(): string {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) {
        return address.address;
      }
    }
  }
  throw new Error("This container has no IPv4 address besides loopback");
}

const providers = [
  {
    name: "docker",
    provider: "/app/examples/provider-docker/index.ts",
    config: { channel: "stdio", network: process.env.GLADE_LEAF_NETWORK || "glade-leaves" },
  },
];

const listen = {
  ssh: { host: containerAddress(), port: 2222 },
  api: { host: containerAddress(), port: 8723 },
  agent: { host: "127.0.0.1", port: 8722 },
  internal: { host: "127.0.0.1", port: 8724 },
};

export default defineConfig({
  server: async () => {
    return {
      listen: { api: listen.api, internal: listen.internal },
      agentUrl: `http://${listen.agent.host}:${listen.agent.port}`,
      internalToken: process.env.GLADE_INTERNAL_TOKEN,
      databaseUrl: required("DATABASE_URL"),
      dataDir: "/data/server",
      providers,
      registry: "local",
      defaultImage: process.env.GLADE_DEFAULT_IMAGE || "alpine:3.23",
    };
  },

  gateway: async () => {
    return {
      listen: { ssh: listen.ssh, agent: listen.agent },
      publicHost: process.env.GLADE_PUBLIC_HOST || "localhost",
      publicPort: Number(process.env.GLADE_PUBLIC_PORT || 2222),
      internalUrl: `http://${listen.internal.host}:${listen.internal.port}`,
      internalToken: process.env.GLADE_INTERNAL_TOKEN,
      dataDir: "/data/gateway",
      providers,
    };
  },
});
