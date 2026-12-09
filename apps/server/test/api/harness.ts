import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { ExtensionHost, Principal } from "@glade/core";
import { Providers } from "@glade/providers";
import { createApi, type Api } from "../../src/api/index.ts";
import type { Db } from "../../src/api/db.ts";
import { Control } from "../../src/control/index.ts";
import type { Admin } from "../../src/control/admin.ts";
import type { Leaves } from "../../src/control/index.ts";
import { createExtensionHost, type ExtensionSource } from "../../src/extensions/host.ts";
import { Images, type BuildResult, type ImageBuilder } from "../../src/images/index.ts";
import { Store } from "../../src/store/index.ts";
import { responseChecker } from "./openapi-check.ts";

/** Tests make their own databases on this server; unset, the local Postgres, through its maintenance database. */
const ADMIN_URL = process.env.GLADE_TEST_DATABASE_URL ?? "postgres://glade:glade@127.0.0.1:5432/postgres";
const FAKE_PROVIDER = fileURLToPath(
  new URL("../../../../packages/providers/test/fixtures/fake-provider.mjs", import.meta.url),
);

/** The leaf a call made `as` an owner comes from: no leaf has this ID. */
export const LEAF_OF_CALLER = "leaf-of-caller";

export function asOwner(owner: string): Principal {
  return { kind: "owner", owner };
}

/** A source under this registry fails its first build, as an image that can't run Rex does, then builds. */
export const FAILS_ONCE = "fails-once.test/";
const failedOnce = new Set<string>();

/** Stands in for the Docker engine and registry: every other source builds, into an image the fake provider takes. */
const builder = {
  resolve: async (source: string): Promise<string> => `sha256:${source}`,
  build: async (source: string): Promise<BuildResult> => {
    if (source.startsWith(FAILS_ONCE) && !failedOnce.has(source)) {
      failedOnce.add(source);
      throw new Error(`${source} does not meet the image contract: rex version failed`);
    }
    return {
      source,
      rexVersion: "test",
      artifacts: [{ kind: "oci", ref: `registry.test/${source}@sha256:00`, arch: "arm64" }],
      arches: [],
    };
  },
} as unknown as ImageBuilder;

export interface CallOptions {
  /** The owner the call acts for, as a call from inside one of its leaves does. Without it: over HTTP, as the operator. */
  as?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

/**
 * The server as `main.ts` composes it: the real store, extension host, image service, `Control`
 * (so the real leaves, admin and API), and the fake provider executable loaded the way a
 * configured provider is. Three things stand in for what isn't here: the image builder (Docker and
 * a registry), no gateway is connected, and each starting leaf is reported ready, as the gateway
 * does once the leaf's agent says so.
 */
export interface Harness {
  api: Api;
  db: Db;
  url: string;
  leaves: Leaves;
  admin: Admin;
  images: Images;
  extensions: ExtensionHost;
  /** The internal API's listener, where the gateway connects, and its token. */
  internal: { url: string; token: string };
  /** A JSON answer is checked against the route's schema in the served OpenAPI document. */
  call(
    method: string,
    path: string,
    opts?: CallOptions,
  ): Promise<{ status: number; body: any; headers: Headers }>;
  /** A new owner, as an SSH key nobody has used yet is. */
  owner(): { id: string };
  close(): Promise<void>;
}

export interface HarnessOptions {
  /** The server's extensions, given its database and public URL. Default: none. */
  extensions?: (ctx: { databaseUrl: string; publicUrl: string }) => ExtensionSource[];
}

async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function adminQuery(query: string): Promise<void> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(query);
  await admin.end();
}

export async function startHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const dbName = `glade_api_test_${randomBytes(4).toString("hex")}`;
  await adminQuery(`CREATE DATABASE ${dbName}`);
  const databaseUrl = new URL(ADMIN_URL);
  databaseUrl.pathname = `/${dbName}`;
  const store = await Store.open(databaseUrl.href);

  const port = await freePort();
  const publicUrl = `http://127.0.0.1:${port}`;
  const sources = opts.extensions?.({ databaseUrl: databaseUrl.href, publicUrl }) ?? [];
  const extensions = await createExtensionHost({ db: store.db, extensions: sources, publicUrl });

  const stateDir = mkdtempSync(join(tmpdir(), "glade-api-test-"));
  const providers = await Providers.load(
    [{ name: "fake", executable: FAKE_PROVIDER, config: { stateDir } }],
    {
      verbs: "lifecycle",
    },
  );

  const images = new Images({ db: store.db, host: extensions, builder });
  const registered = await images.register(null, { name: "default", source: "alpine:3.23" });
  const defaultImage = await images.whenBuilt(registered.id);

  const providerSummaries = () => {
    return providers.list().map((p) => ({
      name: p.name,
      version: p.info.version,
      capabilities: p.info.capabilities,
    }));
  };

  const internalToken = randomBytes(32).toString("hex");
  const control = new Control<Api>({
    store,
    providers,
    extensions,
    images,
    defaultImage: defaultImage.id,
    agentUrl: "ws://127.0.0.1:1",
    listen: { api: { host: "127.0.0.1", port }, internal: { host: "127.0.0.1", port: 0 } },
    internalToken,
    api: ({ leaves, admin }) => {
      return createApi({
        db: store.db,
        leaves,
        admin,
        images,
        providers: providerSummaries,
        extensions,
        publicUrl,
      });
    },
  });
  await control.start();
  const internalAddress = control.listeners[1]!.address() as AddressInfo;

  control.leaves.changes.on("state", (leafId: string, state: string) => {
    if (state === "starting") {
      queueMicrotask(() => control.leaves.ready(leafId));
    }
  });

  const documentResponse = await fetch(`${publicUrl}/v1/openapi.json`);
  const check = responseChecker((await documentResponse.json()) as Record<string, any>);

  const overHttp = async (method: string, path: string, callOpts: CallOptions) => {
    const headers: Record<string, string> = { ...callOpts.headers };
    if (callOpts.body !== undefined) {
      headers["content-type"] = "application/json";
    }

    const requestBody = callOpts.body === undefined ? undefined : JSON.stringify(callOpts.body);
    const response = await fetch(publicUrl + path, { method, headers, body: requestBody });
    const text = await response.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {}
    return { status: response.status, body, headers: response.headers };
  };

  const fromLeafOf = async (owner: string, method: string, path: string, callOpts: CallOptions) => {
    const request = { method, path, headers: callOpts.headers ?? {}, body: callOpts.body };
    const answer = await control.api.dispatch(request, { kind: "leaf", owner, leafId: LEAF_OF_CALLER });
    return { status: answer.status, body: answer.body, headers: new Headers(answer.headers) };
  };

  const call: Harness["call"] = async (method, path, callOpts = {}) => {
    const answer =
      callOpts.as === undefined
        ? await overHttp(method, path, callOpts)
        : await fromLeafOf(callOpts.as, method, path, callOpts);

    const contentType = answer.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      check(method, new URL(publicUrl + path).pathname, answer.status, answer.body);
    }
    return answer;
  };

  return {
    api: control.api,
    db: store.db,
    url: publicUrl,
    leaves: control.leaves,
    admin: control.admin,
    images,
    extensions,
    internal: { url: `http://127.0.0.1:${internalAddress.port}`, token: internalToken },
    call,
    owner() {
      return { id: `SHA256:${randomBytes(32).toString("base64").replace(/=+$/, "")}` };
    },
    async close() {
      await control.close();
      await store.close();
      await adminQuery(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}
