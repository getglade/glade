# Server

The server is the half of Glade that decides things. It owns the database, the public API, the extensions, the image builder, and starting and stopping leaves through their providers. Provider modules run in this process, and an executable provider runs as a child process per verb.

The server answers the gateway in `apps/gateway` over the internal API. It never sees a session's bytes, which stay in the gateway, between Rex clients and the leaves' agents.

`src/main.ts` wires it all together. `src/reset.ts` is `pnpm dev:reset`, and `src/image-build.ts` is `pnpm image:build`.

| Folder | |
| --- | --- |
| `src/control/` | Leaves' lifecycle, session records, `caller.connect`, `session.create`, the internal API's server end |
| `src/api/` | The public HTTP API (`/v1`): zod schemas, OpenAPI |
| `src/extensions/` | The extension host: loads the modules the config names and runs their action and event handlers, routes and credentials |
| `src/images/` | The image builder and the Images service |
| `src/store/` | Postgres via Drizzle, with migrations in `migrations/` (`pnpm db:generate` after schema changes) |

Tests are in `test/`, one folder per source folder, and `pnpm test:apps` runs them. The ones that need Postgres make a throwaway database of their own in the Postgres at `GLADE_TEST_DATABASE_URL`, and drop it afterwards. When that's unset, it's the local Postgres from `pnpm db:up`, reached through its `postgres` maintenance database, so tests never open the `glade` database a dev server uses.

## Control

`Control`, in `src/control/`, is the control plane. It calls the providers' lifecycle verbs, which are create, start, stop, destroy and status. It runs the public API and the internal API, and answers the gateway.

```ts
import { Control } from "./control/index.ts";

const control = new Control({
  store,                         // src/store
  providers,                     // Providers.load(entries, { verbs: "lifecycle" }): each module set up once, for this process
  extensions,                    // src/extensions/host.ts's ExtensionHost
  images,                        // src/images' Images
  defaultImage: image.id,
  agentUrl,                      // GLADE_URL for dial-home agents: the gateway's agent listener
  listen: { api, internal },     // the public API (/v1) and the internal API
  internalToken,                 // what the gateway must send
  api: ({ leaves, admin }) => createApi({ db, leaves, admin, images, providers, extensions, publicUrl }),
});
await control.start();
```

`start()` builds the leaf and admin services, starts the extensions, builds the API and listens on it, reconciles the leaves' recorded state with their providers', and then listens for the gateway. `src/main.ts` is the full wiring, and `tests/harness.ts` a smaller one.

### The internal API

One gateway connects at a time, to `/internal/v1/link` with `Authorization: Bearer <token>`. A missing or wrong token is refused with 401, and a new connection replaces the old one.

The gateway calls:

- `identify` asks who a key is. With `connect`, it also runs `caller.connect`.
- `sessions.*` is list, get, prepare, record, retire and label.
- `leaves.*` is get, owned, sessions, wake, stop, stopIfEmpty and discard.
- `agent.*` is authenticate, api and credentials.

It also sends notes about each leaf's agent, which are `agent.ready`, `agent.bootFailed` and `agent.hookResult`.

When a leaf's last session ends, the gateway calls `leaves.stopIfEmpty`, and the server stops the leaf with the reason `idle` and keeps it. Only an explicit destroy, through the API's `DELETE` or `glade rm`, removes a leaf. `leaves.discard` destroys a leaf the caller never had. That's the new leaf made for a session that its Rex then refused.

A call that looks up a caller's sessions or leaves names the key, which is its owner. A leaf's API call names only the leaf, and the server acts as the leaf's owner from its own record, so a gateway can't make a leaf act for anyone else.

The server calls the gateway's `tunnel.*` calls, which are linked, reconnect, dial, prepareStop and drop. It also calls `rex.createSession` and `rex.sessions`. It sends notes about the running leaves on connect, each leaf's state, sessions made and gone, and keys whose owner has changed, with `key.owner` and `key.changed`.

### Modules

| File | |
| --- | --- |
| `control.ts` | `Control`: the two listeners, the API's hooks, `caller.connect`, and the handlers for the gateway's calls. |
| `gateway-link.ts` | `GatewayLink`: the internal API's server end; the leaves' tunnels as calls to the gateway. |
| `leaves.ts` | `Leaves` (the core's `LeafService`): create, start, stop, destroy and reconcile leaves through their providers; mints each start's agent token; logs the hook results the agent reports, under the leaf. One start or stop per leaf at a time. |
| `sessions.ts` | Session records: the leaf a new session goes on (`leafFor`), recording, waiting sessions, retiring them. |
| `admin.ts` | `Admin` (the core's `AdminService`): every owner's leaves, and stopping any leaf. |
| `request-path.ts` | A request's path, or nothing when the URL parser rejects it. |

## The public API

Glade's public API v1 is in `src/api/`, and runs on [Hono](https://hono.dev). Each resource is its own `OpenAPIHono` router in `src/api/routes/`, a chain of `.openapi(route, handler)` with the handlers inline, and `createApp` mounts them with `app.route("/v1/<resource>", router)`. Each route's zod schemas in `src/api/schemas.ts` validate the request. `app.getOpenAPI31Document` generates `/v1/openapi.json`, an OpenAPI 3.1 document, from the same schemas. `route()` copies each router's OpenAPI registry into the app's, under its prefix.

Handlers get what they use from `c.var.services`, typed `Services` in `src/api/services.ts`. It holds the database and the leaf, admin and image services, among others. `createApp(services)` sets it on every request, so the routers are plain modules with nothing to construct. `factory` in `src/api/app.ts` is `createFactory<AppEnv>()`, for middleware, and `createRouter()` makes a resource router with the same env.

```ts
import { createApi } from "./api/index.ts";

const api = createApi({
  db: store.db,                       // drizzle over src/store's schema
  leaves, admin, images,              // LeafService, AdminService, ImageService (@glade/core)
  providers: () => summaries,         // ProviderSummary[]
  extensions,                         // ExtensionHost: routes() mounted at /v1/x/<name>
  publicUrl: "https://glade.example.com",
});
http.createServer(api.handler);       // all of /v1; by default every caller is the operator
await api.dispatch(req, principal);   // a caller the server already knows: a leaf, through its agent
```

Both run the same Hono app. `handler` is `@hono/node-server`'s `getRequestListener`, so a server can still take WebSocket upgrades alongside it, like the gateway's `/agent/v1`. It swaps `globalThis.Request` and `Response` for the adapter's subclasses, as that adapter does by default. Hono's env is a `Transport`, defined in `src/api/app.ts`. `handler` passes `OverHttp`, and `dispatch` builds a `Request` and passes `Dispatched`. Only `Dispatched` carries a principal, so no HTTP request can set one.

| File | What |
| --- | --- |
| `src/api/index.ts` | `createApi`: the services, `handler`, `dispatch` |
| `src/api/create-app.ts` | `createApp`: body limit, services, who is calling, the routers, extensions, 404/405, errors; the document |
| `src/api/routes/*.ts` | one router per resource: `openapi`, `me`, `leaves`, `images`, `providers`, `events` |
| `src/api/route.ts` | `defineRoute`: `createRoute` with the caller gate, `x-glade-callers` and the response check; response helpers |
| `src/api/app.ts` | the Hono env, `factory`, `createRouter`, the error body, the caller gate, the response check (tests) |
| `src/api/services.ts` | `Services` |
| `src/api/identify.ts` | who is calling: the operator over HTTP, or the principal `dispatch` was given |
| `src/api/events.ts` | `GET /v1/events` as server-sent events (`streamSSE`) |
| `src/api/schemas.ts` | the zod schemas |
| `src/api/db.ts` | the `Db` type |

### Who can call

Glade has no accounts and no sign-in. It's made for a network you trust.

| How the call arrives | Principal |
| --- | --- |
| over HTTP | by default, the operator, whatever credentials it carries |
| `dispatch(req, principal)` | the principal given: a `leaf`, which acts for its owner |

An owner is an opaque string. For a Rex client it's the fingerprint of the SSH key it connected with, so the same key on two computers is the same owner. The operator owns no leaves. Over HTTP it lists every owner's leaves and stops any of them, registers the images every owner may use, and reads the events. Creating, starting and destroying a leaf are up to its owner, from Rex or from inside a leaf with commands like `glade new`.

Each route lists its callers as `x-glade-callers` in the document. The callers are `owner`, `operator` or both. Errors are always `{ "error": { "code", "message" } }`, and `ServiceError`s from the services keep their status and code.

On the routes that can deny, for leaves and images, a `denied` error also has `link` when the extension that denied named a next step with `new Denied(message, { link })`. The link is an absolute HTTP or HTTPS URL. The error also has `userCode` when the extension named a code to enter at that link, like GitHub's device flow. The code is 1 to 64 characters, with no spaces or control characters.

| Status | Code | When |
| --- | --- | --- |
| 400 | `invalid_request` | the params, query or body don't match the schema (`body: name: …`), or the body isn't JSON |
| 403 | `operator_only`, `owner_only` | the caller may not use this route |
| 403 | `denied` | an extension refused the action |
| 404 | `not_found` | no such route, or no such resource |
| 405 | `method_not_allowed` | the path exists with other methods |
| 409 | `images_prebuilt` | registering an image, or creating a leaf from a reference that isn't a listed image's name, on a server that runs only the images in its config |
| 413 | `too_large` | the body is over 1 MiB |
| 415 | `unsupported_media_type` | a body that isn't `application/json` |

The caller check runs before validation, so a caller who may not use a route gets 403, not 400.

### Extension routes

An extension has a Hono app for each set of callers, and `ExtensionHost.routes()` returns them. `glade.routes` is for owners and the operator, and each `glade.routesFor(...)` app is for the callers it names. `createApi` mounts each app at `/v1/x/<name>`, and `forCallers` in `src/api/app.ts` wraps every handler, `use` middleware included. A wrapped handler runs only for that app's callers, and is skipped for anyone else, recording the refusal. If no handler answers, the not-found handler answers with the first refusal, a 403 `owner_only` or `operator_only`. With no refusal, it answers 404 or 405. So a route for one kind of caller leaves the other apps' routes, and their middleware, closed to everyone else. Each caller check runs once per request.

The mounted routes run in the request's own context, over HTTP and through `dispatch`, so `c.var.principal` is set the same way either way. Errors go through the app's `onError`. The OpenAPI document lists only `/v1/x/{extension}/{path}`, not an extension's own routes.

### Operator actions and events

- **Operator actions**, like listing every owner's leaves and stopping any leaf, go through `admin`, which names its target leaf.
- **Events.** `GET /v1/events?after=<seq>` streams the `events` table as server-sent events, polling once a second, until the client disconnects or `api.close()` runs. `Last-Event-ID` works in place of `after`. Through `dispatch`, and for `HEAD`, it returns the backlog only.

`test/api/` creates a throwaway database, applies the store's migrations, and drops it afterwards. The services are fakes.

## The extension host

The extension host in `src/extensions/` loads the extension modules the config names and runs them. It runs their handlers before the core's actions, delivers events from the `events` outbox, and serves their routes and their leaf credentials. What an extension itself sees is `@glade/core`, documented in [packages/core](../../packages/core/README.md).

```ts
import { createExtensionHost } from "./extensions/host.ts";

const host = await createExtensionHost({
  db: store.db,                                            // for the events outbox and cursors
  extensions: [{ module: "/opt/glade/billing.ts", config: { … } }],
  publicUrl: "https://glade.example.com",                  // glade.publicUrl
});
host.start({ leaves, admin, keys });   // Control.start() does this; it also starts event delivery

// The core runs each action through it; `perform` is the rest of the action from that point.
const leaf = await host.run("leaf.create", { owner, name, provider, size, imageId }, () => createIt());
host.handles("caller.connect");   // whether any extension handles an action
await host.stop();                // stops event delivery, then runs each extension's onStop handlers
```

An entry's `module` is an absolute path or an `Extension`, and a bare module stands for an entry with no config. An extension runs in this process and can read anything it can. There's no list of secrets. An extension's secrets come in its `config`.

| File | |
| --- | --- |
| `host.ts` | `createExtensionHost`: loads entries, runs setup, runs actions through their handlers, mints credentials |
| `actions.ts` | Runs an action's handlers in order, with their timeout and the action's failure rule |
| `delivery.ts` | Event delivery: a cursor per consumer in `event_cursors`, retries, gaps |
| `load.ts` | `loadExtensions`: the host for the server's config, with a failure as a `ConfigError` |
| `names.ts`, `timeout.ts`, `log.ts` | The known names, timeouts, the host's logger |

## Images

Glade uses OCI images for leaves. The image builder in `src/images/` makes any OCI image that can run Rex into a leaf image. When a leaf names an image by reference, the builder builds it on first use. It takes the image from the local Docker engine when it's there and hasn't been registered, and otherwise pulls it. A pull that fails falls back to the engine's copy. For each arch it:

1. **Checks the image with Docker.** The image must be Linux amd64 or arm64, with musl at `/lib/ld-musl-*` or glibc 2.26 or later, and `/bin/sh`. Its optional `dev.glade.config` label must be valid. Then the builder runs `rex version` inside the image and rejects the image if that fails. `busybox:glibc` fails, for example, because it lacks `libdl.so.2`.
2. **Builds a derived image** from the source's image ID, through a temporary tag, since BuildKit resolves `FROM <digest>` from a registry. It adds `opt/glade/{bin/glade-agent,rex/rex}`, the `usr/local/bin/glade` link and `usr/local/bin/rex` wrapper, `agent.json` from the label, the welcome screen's `etc/profile.d/90-glade-welcome.sh`, and `ENTRYPOINT glade-agent daemon`. It pushes the result to the configured registry, referenced by digest. With `keepLocal`, which the server's `registry: "local"` sets, the builder doesn't push it. It stays in the engine as `glade-local/<name>:<tag>-<arch>`, referenced by its image ID.

The build result records the source's ENTRYPOINT followed by its CMD as `command`, which sessions on the image run. It's empty when the image sets neither.

The builder adds the welcome screen unless `welcome` is false, which the server's `welcomeScreen` setting controls. `/etc/profile.d/90-glade-welcome.sh` runs `glade welcome` once per person, in their first interactive login shell, and `/usr/local/bin/welcome` links to the agent to show it again. Those two are the only paths outside `/opt/glade` and `/usr/local/bin/glade` that a build writes.

The builder downloads Rex from its release list at `https://blob.superlogical.com/api/releases/rex/<channel>`, checks it against the listed sha256, and caches it.

`Images` implements `ImageService` over the store's `images` table. `register` stores the image inside `image.register` handlers, then builds it in the background and writes `image.built`. `forReference(source)` is how `leaves.create(caller, { image })` gets an image. It resolves the reference to its image ID, which is its digest. Then it reuses an operator image built from that digest or registers one, once for concurrent callers. It doesn't wait for the build. `whenReady(imageId)` does, and the leaf service calls it in the background while the leaf is `creating`.

### Prebuilt images

A server with `images` in its config builds nothing. `setupImages` gives `Images` no builder, so the server needs no Docker, agent binary or registry. `forReference(name)` returns the listed image of that name, so a leaf or an extension can name one. `register`, and `forReference` with any other name, fail with 409 `images_prebuilt` and the message "This server runs only the images in its config; it doesn't build." A build queued before the config listed images fails with the same message when `resume()` runs it.

At start, `ensurePrebuiltImages` in `src/images/prebuilt.ts` records each listed image by name. Each record is an operator image, with a null `owner`, status `ready` and `source` `"prebuilt"`.

- A new name gets a record.
- An image whose artifacts or command changed is updated in place, so its ID stays the same and leaves on it keep working.
- An unchanged one is left alone, so a restart with the same config writes nothing.
- Records of images that are no longer listed stay.

It warns about an image a provider can't run, and returns the record of `defaultImage`, which the config has already checked is one of the names.

### pnpm image:build

`pnpm image:build <source> [--name N] [--arch amd64,arm64] (--registry host/path | --local)` runs `ImageBuilder` on this machine and prints the image's `images` entry as JSON on stdout. Logs go to stderr. It uses no database and reads no config.

- Leaves run the hooks in the source image's own `/opt/glade/hooks.d`, if it has one. "Leaf images" in `docs/agent-protocol.md` describes them. `COPY opt/glade /opt/glade` merges into it rather than replacing it.
- `--no-welcome` leaves out the welcome screen. The config's `welcomeScreen` applies only to the server's own builds.
- `--local` keeps the images in this engine as `glade-local/<name>:<time>-<arch>`, with their image IDs as refs, for another tool to push.
- Without `--arch` it builds for this machine's arch.

The glade-agent in an image is always built from this checkout. `image:build`, and a server that builds images, run `agent/build.sh` once per process rather than reuse what's in `agent/dist`, which may be from another commit. The agent's version is the commit, with `-dirty` when `agent/` has uncommitted changes, and each image carries it in its `dev.glade.agent` label.

### Tests

The builder's tests need Docker, Go for the agent, and a registry for pushed images, which `pnpm test:docker` provides. The service's tests need Postgres.

```sh
sh scripts/with-test-registry.sh node --test apps/server/test/images/docker/builder.test.ts   # a throwaway registry:2, removed afterwards
node --test apps/server/test/images/docker/local.test.ts # Docker only: local images, keepLocal, the recorded command, the welcome screen
node --test apps/server/test/images/register.test.ts     # Postgres only: register, builds and visibility with a fake builder
node --test apps/server/test/images/references.test.ts   # Postgres only: forReference with a fake builder
node --test apps/server/test/images/prebuilt.test.ts     # neither: prebuilt images with a fake store, image:build's arguments
```

## The store

The store in `src/store/` keeps the control plane's records in Postgres, through [Drizzle](https://orm.drizzle.team). It records leaves, which leaf holds which session, images and events. Every method is async.

```ts
import { Store } from "./store/index.ts";

const store = await Store.open(config.databaseUrl);                     // migrates first
const store = await Store.open(url, { migrate: false });               // only checks the schema is current
await Store.migrate(adminUrl);                                          // what pnpm db:migrate runs
```

### Schema

`src/store/schema.ts` has four tables:

- **`leaves`** has each leaf's owner, provider, image and state. A leaf's owner is an opaque string the core only compares, and names are unique per owner.
- **`sessions`** maps a session ID to its leaf, owner and label, and the ID the leaf's Rex gave it. That ID is null while the session waits for its leaf to wake. A session's owner is its leaf's.
- **`images`** has each image's source digest, and its ENTRYPOINT and CMD as `command`, which sessions on the image run.
- **`events`** is the outbox that extensions' event handlers read from.

`test/store/migrations.test.ts` checks the constraint the schema promises, that names are unique per owner.

### Migrations

- After changing `schema.ts`, run `pnpm db:generate`. drizzle-kit writes a migration to `migrations/`. Commit it.
- Locally, the server applies migrations when it starts. `pnpm db:up` runs Postgres from the root `docker-compose.yml`.
- Where the server's role may only read and write rows, with `pg_read_all_data` and `pg_write_all_data`, run `DATABASE_ADMIN_URL=… pnpm db:migrate` first, as a role that can change the schema. Without `DATABASE_ADMIN_URL`, `pnpm db:migrate` uses `server().databaseUrl`. Then start the server with `migrateOnStart: false`, and it only checks that every migration in `migrations/meta/_journal.json` has been applied.

Tests get a database of their own per run.
