import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadGatewayConfig, publicListeners } from "@glade/config";
import { ConfigError, loadConfig } from "../apps/server/src/config.ts";

const TOKEN = "t".repeat(32);
const PROVIDERS = [{ name: "mac", provider: "/opt/glade/provider" }];
const SERVER = {
  internalToken: TOKEN,
  databaseUrl: "postgres://db/glade",
  providers: PROVIDERS,
};
const GATEWAY = { internalToken: TOKEN, providers: PROVIDERS };

type Settings = Record<string, unknown>;

/** A config module whose server() and gateway() return these settings. */
function configModule(server: Settings, gateway: Settings): string {
  return [
    "export default {",
    `  server: async () => (${JSON.stringify(server)}),`,
    `  gateway: async () => (${JSON.stringify(gateway)}),`,
    "};",
    "",
  ].join("\n");
}

/** Runs fn with GLADE_CONFIG naming the file, as an install names its config. */
async function withConfigAt(path: string, fn: () => Promise<void>): Promise<void> {
  const before = process.env.GLADE_CONFIG;
  process.env.GLADE_CONFIG = path;
  try {
    await fn();
  } finally {
    if (before === undefined) {
      delete process.env.GLADE_CONFIG;
    } else {
      process.env.GLADE_CONFIG = before;
    }
  }
}

async function withFile(text: string, fn: () => Promise<void>): Promise<void> {
  const dir = mkdtempSync("/tmp/rsv-cfg-");
  const path = join(dir, "glade.config.mjs");
  writeFileSync(path, text);
  try {
    await withConfigAt(path, fn);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function withServer(server: Settings, fn: () => Promise<void>): Promise<void> {
  return withFile(configModule(server, GATEWAY), fn);
}

function withGateway(gateway: Settings, fn: () => Promise<void>): Promise<void> {
  return withFile(configModule(SERVER, gateway), fn);
}

it("reads each process's settings, with defaults for what they leave out", async () => {
  const server = {
    ...SERVER,
    publicUrl: "https://glade.example.com/",
    providers: [
      {
        name: "cloud",
        executable: "/usr/local/bin/glade-provider-example",
        config: { workerUrl: "https://leaves.example.com" },
        secrets: { CF_ACCESS_CLIENT_ID: "id-1" },
      },
      { name: "mac", provider: "/opt/glade/glade-provider-orbstack.ts" },
    ],
    extensions: [
      { module: "/opt/glade/billing.ts", config: { databaseUrl: "postgres://billing@db/billing" } },
      "/opt/glade/admin.ts",
    ],
    defaultImage: "img_1",
    registry: "registry.example.com/glade",
    welcomeScreen: false,
  };
  const gateway = {
    ...GATEWAY,
    listen: { ssh: { host: "0.0.0.0", port: 2200 }, agent: { port: 9000 } },
    idle: { stopSeconds: 60 },
  };

  await withFile(configModule(server, gateway), async () => {
    const c = await loadConfig();
    const g = await loadGatewayConfig();

    assert.deepEqual(g.listen, {
      ssh: { host: "0.0.0.0", port: 2200 },
      agent: { host: "127.0.0.1", port: 9000 },
    });
    assert.deepEqual(c.listen, {
      api: { host: "127.0.0.1", port: 8723 },
      internal: { host: "127.0.0.1", port: 8724 },
    });
    assert.equal(g.internal.url, "http://127.0.0.1:8724");
    assert.equal(c.agentUrl, "http://127.0.0.1:8722");
    assert.equal(c.publicUrl, "https://glade.example.com");
    assert.equal(c.migrateOnStart, true);
    assert.deepEqual(c.providers, [
      {
        name: "cloud",
        executable: "/usr/local/bin/glade-provider-example",
        config: { workerUrl: "https://leaves.example.com" },
        secrets: { CF_ACCESS_CLIENT_ID: "id-1" },
      },
      { name: "mac", provider: "/opt/glade/glade-provider-orbstack.ts", config: {} },
    ]);
    assert.deepEqual(c.extensions, [
      { module: "/opt/glade/billing.ts", config: { databaseUrl: "postgres://billing@db/billing" } },
      { module: "/opt/glade/admin.ts", config: {} },
    ]);
    assert.equal(c.defaultImage, "img_1");
    assert.equal(c.registry, "registry.example.com/glade");
    assert.equal(c.welcomeScreen, false);
    assert.equal(g.idle.stopSeconds, 60);
    assert.equal(g.idle.inputSeconds, 1200);
  });
});

it("refuses a missing file, a module that isn't a config, and a function that throws", async () => {
  await withConfigAt("/tmp/rsv-no-such-dir/glade.config.ts", async () => {
    await assert.rejects(loadConfig(), /No config file at/);
  });

  await withFile("export default { server: async () => ({}) };\n", async () => {
    await assert.rejects(loadGatewayConfig(), /must default-export defineConfig\(\{ server, gateway \}\)/);
  });

  const throwing = [
    "export default {",
    "  server: async () => { throw new Error('vault is sealed'); },",
    `  gateway: async () => (${JSON.stringify(GATEWAY)}),`,
    "};",
  ].join("\n");
  await withFile(throwing, async () => {
    await assert.rejects(loadConfig(), /server\(\) in .* failed: vault is sealed/);
  });
});

it("refuses bad settings with the key and the file", async () => {
  await withServer({ ...SERVER, welcomeScreen: "no" }, async () => {
    await assert.rejects(loadConfig(), /server\(\)\.welcomeScreen in .* must be true or false/);
  });
  await withServer({ ...SERVER, databaseUrl: undefined }, async () => {
    await assert.rejects(loadConfig(), /server\(\)\.databaseUrl in .* is required/);
  });
  await withGateway({ ...GATEWAY, idle: { stopSeconds: "5" } }, async () => {
    await assert.rejects(loadGatewayConfig(), /gateway\(\)\.idle\.stopSeconds in .* must be a number/);
  });
});

it("refuses provider entries without exactly one of a module and an executable, or with secrets on a module", async () => {
  const cases: [unknown, RegExp][] = [
    [
      [{ name: "x", provider: "./relative" }],
      /providers\[0\]\.provider in .* \("x"\) must be the absolute path of a provider module/,
    ],
    [
      [{ name: "x", executable: "bin/x" }],
      /providers\[0\]\.executable in .* \("x"\) must be the absolute path of a provider executable/,
    ],
    [
      [{ name: "x", provider: "/p.ts", executable: "/p" }],
      /providers\[0\] in .* \("x"\) has both a provider and an executable/,
    ],
    [[{ name: "x" }], /providers\[0\] in .* \("x"\) needs a provider \(a module's path\) or an executable/],
    [[{ provider: "/p.ts" }], /providers\[0\] in .* needs a name/],
    [
      [{ name: "x", provider: "/p.ts", secrets: { KEY: "v" } }],
      /providers\[0\]\.secrets in .* \("x"\) is only for an executable: .* put the values it needs in its config/,
    ],
    [[{ name: "x", executable: "/p", secrets: ["KEY"] }], /providers\[0\]\.secrets in .* must be an object/],
    [
      [{ name: "x", executable: "/p", secrets: { KEY: 1 } }],
      /providers\[0\]\.secrets\.KEY in .* must be a string/,
    ],
  ];
  for (const [providers, error] of cases) {
    await withServer({ ...SERVER, providers }, async () => {
      await assert.rejects(loadConfig(), error, JSON.stringify(providers));
    });
  }
});

it("refuses extension entries that aren't absolute modules with an object config, or that list secrets", async () => {
  const cases: [unknown, RegExp][] = [
    ["/opt/glade/billing.ts", /extensions in .* must be a list/],
    [["./billing.ts"], /extensions\[0\] in .* must be the absolute path of an extension module/],
    [[{ module: "billing" }], /extensions\[0\]\.module in .* must be the absolute path/],
    [[{ config: {} }], /extensions\[0\] in .* needs a module/],
    [[{ module: "/opt/b.ts", config: [1] }], /extensions\[0\]\.config in .* must be an object/],
    [[{ module: "/opt/b.ts", secrets: ["KEY"] }], /extensions\[0\]\.secrets in .* is gone/],
    [[42], /extensions\[0\] in .* must be an absolute module path or an object/],
  ];
  for (const [extensions, error] of cases) {
    await withServer({ ...SERVER, extensions }, async () => {
      await assert.rejects(loadConfig(), error, JSON.stringify(extensions));
    });
  }

  await withServer(SERVER, async () => {
    assert.deepEqual((await loadConfig()).extensions, []);
  });
});

it("has no default provider: a config without one is refused", async () => {
  await withServer({ ...SERVER, providers: [] }, async () => {
    await assert.rejects(loadConfig(), ConfigError);
  });
});

it("refuses to start either process without the internal token, or with a short one", async () => {
  await withServer({ ...SERVER, internalToken: undefined }, async () => {
    await assert.rejects(loadConfig(), /server\(\)\.internalToken in .* is required/);
  });
  await withGateway({ ...GATEWAY, internalToken: undefined }, async () => {
    await assert.rejects(loadGatewayConfig(), /gateway\(\)\.internalToken in .* is required/);
  });
  await withGateway({ ...GATEWAY, internalToken: "short" }, async () => {
    await assert.rejects(loadGatewayConfig(), /must be at least 32 characters/);
  });
});

it("shows the SSH listener's port unless publicPort names another", async () => {
  await withGateway({ ...GATEWAY, listen: { ssh: { port: 2222 } } }, async () => {
    const g = await loadGatewayConfig();
    assert.equal(g.publicPort, 2222);
  });
  await withGateway({ ...GATEWAY, listen: { ssh: { port: 2222 } }, publicPort: 2322 }, async () => {
    const g = await loadGatewayConfig();
    assert.equal(g.listen.ssh.port, 2222);
    assert.equal(g.publicPort, 2322);
  });
});

it("refuses a process's two listeners on one port", async () => {
  await withGateway({ ...GATEWAY, listen: { ssh: { port: 8722 } } }, async () => {
    await assert.rejects(loadGatewayConfig(), /listen\.ssh in .* and listen\.agent both use port 8722/);
  });
  await withServer({ ...SERVER, listen: { api: { port: 8724 } } }, async () => {
    await assert.rejects(loadConfig(), /listen\.api in .* and listen\.internal both use port 8724/);
  });
});

it("names the listeners on a public address, and not loopback, private or tailnet ones", () => {
  const hosts = [
    "127.0.0.1",
    "::1",
    "10.1.2.3",
    "172.20.0.1",
    "192.168.1.5",
    "100.101.102.103",
    "fd7a:115c:a1e0::1",
    "glade.internal",
    "0.0.0.0",
    "::",
    "203.0.113.7",
    "2001:db8::1",
  ];
  const listen = Object.fromEntries(hosts.map((host, i) => [host, { host, port: 2000 + i }]));
  const named = publicListeners(listen).map((l) => l.name);
  assert.deepEqual(named, ["0.0.0.0", "::", "203.0.113.7", "2001:db8::1"]);
});

const ARM = { kind: "oci", ref: "registry.example.com/glade/base@sha256:aa", arch: "arm64" };
const AMD = { kind: "oci", ref: "registry.example.com/glade/base@sha256:bb", arch: "amd64" };

it("reads prebuilt images, whose first is the default image unless defaultImage names another", async () => {
  await withServer({ ...SERVER }, async () => {
    const c = await loadConfig();
    assert.equal(c.images, undefined);
    assert.equal(c.defaultImage, "alpine:3.23");
  });

  const images = [
    { name: "base", artifacts: [ARM, AMD] },
    { name: "node-22", artifacts: [ARM], command: ["node"] },
  ];
  await withServer({ ...SERVER, images }, async () => {
    const c = await loadConfig();
    assert.deepEqual(c.images, images);
    assert.equal(c.defaultImage, "base");
  });
  await withServer({ ...SERVER, images, defaultImage: "node-22" }, async () => {
    const c = await loadConfig();
    assert.equal(c.defaultImage, "node-22");
  });
});

it("refuses prebuilt images it can't run, naming the key and the file", async () => {
  const cases: Array<[unknown, RegExp]> = [
    [{}, /server\(\)\.images in .* must be a list/],
    [[], /server\(\)\.images in .* is empty/],
    [["base"], /server\(\)\.images\[0\] in .* must be an object/],
    [[{ artifacts: [ARM] }], /server\(\)\.images\[0\] in .* needs a name/],
    [[{ name: "Base Image", artifacts: [ARM] }], /images\[0\]\.name in .* \("Base Image"\) must be 1 to 64/],
    [[{ name: "x".repeat(65), artifacts: [ARM] }], /images\[0\]\.name in .* must be 1 to 64/],
    [
      [
        { name: "base", artifacts: [ARM] },
        { name: "base", artifacts: [AMD] },
      ],
      /images\[1\]\.name in .*: two images are named "base"/,
    ],
    [[{ name: "base" }], /images\[0\]\.artifacts in .* \("base"\) must list at least one artifact/],
    [[{ name: "base", artifacts: [] }], /must list at least one artifact/],
    [
      [{ name: "base", artifacts: [{ ...ARM, kind: "vm" }] }],
      /images\[0\]\.artifacts\[0\]\.kind in .* must be "oci"/,
    ],
    [
      [{ name: "base", artifacts: [{ ...ARM, arch: "riscv64" }] }],
      /images\[0\]\.artifacts\[0\]\.arch in .* must be "amd64" or "arm64"/,
    ],
    [[{ name: "base", artifacts: [ARM, { ...ARM, ref: "other@sha256:cc" }] }], /has two arm64 artifacts/],
    [
      [{ name: "base", artifacts: [{ ...ARM, ref: "" }] }],
      /images\[0\]\.artifacts\[0\]\.ref in .* is required/,
    ],
    [
      [{ name: "base", artifacts: [{ kind: "oci", arch: "arm64" }] }],
      /artifacts\[0\]\.ref in .* is required/,
    ],
    [
      [{ name: "base", artifacts: [ARM], command: "node" }],
      /images\[0\]\.command in .* must be a list of strings/,
    ],
  ];
  for (const [images, message] of cases) {
    await withServer({ ...SERVER, images }, async () => {
      await assert.rejects(loadConfig(), (e: unknown) => {
        return e instanceof ConfigError && message.test(e.message);
      });
    });
  }

  const images = [{ name: "base", artifacts: [ARM] }];
  await withServer({ ...SERVER, images, defaultImage: "alpine:3.23" }, async () => {
    await assert.rejects(
      loadConfig(),
      /server\(\)\.defaultImage in .* \("alpine:3\.23"\) isn't one of the images: name one of "base"/,
    );
  });
});
