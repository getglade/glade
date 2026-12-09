// Copy to glade.config.ts (git-ignored) and fill in your paths. Both processes import this file:
// the server calls only server() and the gateway only gateway(). Code at the top runs in both, so
// fetch secrets inside the function that needs them. Extensions and providers are named by path,
// never imported here, so the gateway loads no extension code.
import { join } from "node:path";
import { defineConfig } from "@glade/config";

const repo = import.meta.dirname;

const providers = [
  {
    name: "docker",
    provider: join(repo, "examples/provider-docker/index.ts"),
  },
];

const listen = {
  ssh: { host: "127.0.0.1", port: 2222 },
  agent: { host: "127.0.0.1", port: 8722 },
  api: { host: "127.0.0.1", port: 8723 },
  internal: { host: "127.0.0.1", port: 8724 },
};

export default defineConfig({
  server: async () => {
    return {
      listen: { api: listen.api, internal: listen.internal },
      agentUrl: `http://${listen.agent.host}:${listen.agent.port}`,
      internalToken: process.env.GLADE_INTERNAL_TOKEN,
      databaseUrl: "postgres://glade:glade@127.0.0.1:5432/glade",
      providers,
      registry: "local",
      // Or run only images built ahead of time, and build nothing here (no Docker needed):
      // `pnpm image:build alpine:3.23 --registry registry.example.com/glade` prints an entry.
      // images: [
      //   {
      //     name: "alpine-3.23",
      //     artifacts: [
      //       { kind: "oci", ref: "registry.example.com/glade/alpine-3.23@sha256:…", arch: "arm64" },
      //     ],
      //     command: ["/bin/sh"],
      //   },
      // ],
      // defaultImage: "alpine-3.23",
      // Without an extension, any SSH key that reaches this server can use it. The welcome example
      // asks each new key for a username and a password first. It is an example, not for production,
      // and the HTTP API stays open to whoever can reach it: keep this on a network you trust.
      extensions: [
        {
          module: join(repo, "examples/extensions/welcome/index.ts"),
          config: { database: join(repo, ".data/welcome.sqlite") },
        },
      ],
    };
  },

  gateway: async () => {
    return {
      listen: { ssh: listen.ssh, agent: listen.agent },
      internalUrl: `http://${listen.internal.host}:${listen.internal.port}`,
      internalToken: process.env.GLADE_INTERNAL_TOKEN,
      providers,
    };
  },
});
