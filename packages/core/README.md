# @glade/core

The extension SDK. Glade uses extensions to decide who can use a leaf and what they can do on it. You write an extension against this package. It has `defineExtension` and the API an extension sees, in `src/extensions.ts`. It also has the types the server and extensions share, such as leaves, sessions, images, principals and events, in `src/services.ts` and `src/events.ts`. The server loads and runs extensions, in `apps/server/src/extensions/`.

## Writing an extension

An extension is a TypeScript module that default-exports `defineExtension(name, setup)`. The server loads it once at start and calls `setup`, where it registers handlers for the things it cares about.

```ts
import { defineExtension, Denied, ServiceError } from "@glade/core";

export default defineExtension("billing", async (glade) => {
  const settings = parseSettings(glade.config);           // its `config` entry, secrets included; validate it
  const db = await connect(settings.databaseUrl);
  const stripe = settings.stripeKey;

  glade.on("leaf.start", async (c) => {                   // before every start, wakes included
    if (!(await hasHours(db, c.input.leaf.owner))) {
      throw new Denied("Your plan has no hours left.");    // the start never runs
    }
  });                                                      // returning lets it go ahead
  glade.on("leaf.started", async (e, core) => {
    await core.admin.stopLeaf(e.data.leafId, "extension");
  });
  glade.routes.post("/opt-in", async (c) => {              // Hono, at /v1/x/billing/opt-in
    if (c.var.principal.kind === "operator") {
      throw new ServiceError(403, "owner_only", "Only a leaf's owner can opt in.");
    }
    return c.body(null, 204);
  });
  glade.routesFor("public").post("/stripe", async (c) => { // the same prefix, for anyone
    return c.body(null, 204);                              // c.var.principal: Principal | undefined
  });
  glade.leaf.credentials("stripe", (leaf, core) => mint(leaf, stripe)); // glade-agent credentials stripe
  glade.log.info("Billing loaded");                        // LogTape, category glade.ext.billing
});
```

`caller.connect`, `session.create`, `routesFor` and images named by reference (`leaves.create(caller, { image })`) are provisional and may still change.

| Member | What it does |
| --- | --- |
| `name`, `config`, `log` | The extension's own name, its `config`, and a LogTape `Logger`. `config` is `unknown`, and `{}` when the entry has none. |
| `publicUrl` | The server's public URL, with no trailing slash, for links the extension hands out. |
| `on(action, handler)` | Runs `(c)` before an action, wherever the action is triggered. The actions are `leaf.create`, `leaf.start`, `image.register`, `caller.connect` and `session.create`. See [Actions](#actions). |
| `on(event, handler)` | Runs `(e, core, signal)` after an event. Events are named in the past tense, like `leaf.created` and `leaf.started`. `signal` aborts when the handler's 30 seconds are up. See [Events](#events). |
| `routes` | A `Hono<ExtensionEnv>` app that the API mounts at `/v1/x/<name>`, for owners, their leaves and the operator. Handlers get `c.var.principal` and `c.var.core`. |
| `routesFor(...callers)` | Another Hono app at the same prefix, for other callers. Pass `"public"` on its own, or any of `"owner"` and `"operator"`. Its handlers, `use` included, run only for those callers, and `ExtensionEnv<C>` types `c.var.principal` to match. The same callers always get the same app. |
| `leaf.credentials(name, handler)` | Answers `glade-agent credentials <name>` from a root process in a leaf, such as one of its image's hooks, with the handler's return value as JSON. [Leaf images](../../docs/agent-protocol.md#leaf-images) covers the hooks an image puts in `/opt/glade/hooks.d`. |
| `onStop(handler)` | Runs once when the server stops, after event delivery has stopped. Use it to stop timers and close connections. The last-loaded extension goes first, and each gets 5 seconds, set by `STOP_TIMEOUT_MS`. The server logs a failure. |

You can only register during `setup`. The server throws on unknown names and on calls made after setup, and refuses routes added after setup.

### Trust

An extension runs in the server process and can read anything the server can, including its environment, its files and its database. There's no sandbox and no list of secrets. The operator gives an extension what it needs, secrets included, in its `config`, so only list extensions you trust.

### Actions

An action handler runs before the action and can stop it. `c.action` is the action's name, and `c.input` is a frozen copy of what the action is about, typed by `ActionMap`. `c.core` is the core's services. An action's handlers run one after another, in the order the extensions were loaded and then the order they were registered, and then the action runs. What happened afterwards arrives as an event.

| If a handler… | Then |
| --- | --- |
| returns | The next handler runs, then the action. |
| throws `Denied(message, { link?, userCode? })` | The action doesn't run. The caller gets 403 `denied` with the message, and the link and code if given. |
| throws anything else, or isn't done within 2 s | For `leaf.create`, `image.register` and `session.create`, the action is denied with "This can't be checked right now…". For `leaf.start` and `caller.connect`, the server logs the failure and the action goes ahead. |

Each handler gets its own 2 seconds, set by `ACTION_TIMEOUT_MS`, and the action's own time isn't counted. Only `Denied` denies. Any other error, even a 403 `ServiceError`, counts as a failure.

`link` is where the person can take the next step, like linking an account or picking a plan. It must be an absolute HTTP or HTTPS URL. `Denied` checks it when it's made, so a bad link is a failure too. The caller gets it as `error.link`. `userCode` is a code the person enters at that link, like GitHub's device code. It must be 1 to 64 characters with no spaces or control characters, and only comes with a `link`. The caller gets it as `error.userCode`.

### Events

An event handler runs after something has happened, and can't change it. The events are `leaf.created`, `leaf.started`, `leaf.stopped`, `leaf.destroyed`, `session.created` and `image.built`, defined in `src/events.ts`. `leaf.stopped` carries a `reason`, which is `idle`, `user`, `operator`, `extension` or `reconciled`. A handler gets `e`, which is `{ seq, type, at, data }`, and `core`.

The core writes each event in the same transaction as the change it describes, and the server delivers it afterwards, so a handler never holds up or fails what it hears about. When a handler throws or isn't done within 30 seconds, the server logs it and retries it with backoff, starting at 1 second and doubling up to 60. The events after it wait. Events arrive at least once, in order for each extension, so a handler may see one twice. Make handlers idempotent. An extension starts with the events written after it was first registered.

`leaf.destroyed` is how an extension learns a leaf is gone, so it can clean up what it keeps for it. Its `data` is `{ leafId, owner, provider, size }`. It's written once the provider's destroy has succeeded, so it never arrives for a leaf that still exists. Only an explicit destroy writes it, through `core.leaves.destroy`, the API's `DELETE /v1/leaves/{id}` or `glade rm`. A leaf whose last session ends is stopped with the reason `idle`, and keeps its record and its files.

```ts
glade.on("leaf.destroyed", async (e) => {
  await forgetLeaf(e.data.owner, e.data.leafId);         // idempotent: it may run twice
});
```

### Who is calling

Glade has no accounts and no sign-in. A `Principal` is one of three kinds:

- An **`owner`** is a Rex client. Its owner is its SSH key's fingerprint, so the same key on two computers is the same owner.
- A **`leaf`** is a call from inside a leaf, acting for the leaf's owner.
- The **`operator`** is everyone who reaches the HTTP API.

An owner is an opaque string. The core takes it from the caller and compares it, and never reads it.

### caller.connect

`caller.connect` runs when a Rex client connects over SSH, before the gateway answers it with the caller's sessions. `c.input` is `{ principal }`, the `owner` principal of the client's SSH key. `Denied` refuses the connection, and Rex shows the message. Any other failure, or a timeout, lets it go ahead. With no handler on it, every key connects.

An extension can make leaves for the owner here, but the client is waiting on it and the handler has the same 2 s as any other, so record and don't boot. `createSession` on a leaf that isn't started records the session as waiting, and opening it from Rex wakes the leaf.

### session.create

`session.create` runs when a Rex client opens a new session. `c.input` is `{ principal, label? }`, the caller and the label it asked for. Once the handlers have run, the core opens the session on a new leaf of the caller's. `Denied` refuses it with its message. Any other failure or a timeout refuses it too, so it fails closed, like `leaf.create`. A session runs its leaf's image's ENTRYPOINT and CMD, or a shell when the image sets neither, so `createSession(caller, leafId, { label? })` takes no command.

### Images by reference

`core.leaves.create(caller, { name, image })` can take an OCI reference instead of a registered image's `imageId`, but not both. The core builds the image the first time it sees its digest, as an operator image, and reuses that build after. The call returns the leaf at once, in the `creating` state, while the build runs. Sessions on the leaf wait until it's ready.

### The core's services

Every handler gets the core's services, typed `CoreServices`. Action handlers get them as `c.core`, event and credential handlers as their second argument, and routes as `c.var.core`.

- **`leaves`** is the public API's `LeafService`. Each call names the principal it acts for, as in `core.leaves.create(caller, …)`, and `ownerOf(principal)` says whose leaves those are. The operator owns no leaves, so `leaves` refuses it.
- **`admin`** is the operator's `AdminService`. `leaves()` lists every owner's leaves, and `stopLeaf(leafId, reason)` stops any of them.

`setup` doesn't get them. The server loads extensions, and builds its default image, before it has made these services. `Control.start()` hands them to the extension host as soon as it has, so a handler always gets them. An `image.register` handler is the exception. It also runs for the default image at start, so its `c` has no `core`.

### Storage

The core keeps nothing for an extension. One that stores data brings its own client and migrations, pointed at a database by its config. The [welcome example](../../examples/extensions/welcome) keeps its accounts in SQLite this way.

## Files

| File | |
| --- | --- |
| `src/extensions.ts` | `defineExtension`, `GladeExtensionApi`, `ActionMap`, `ActionHandler`, `Denied`, `ExtensionHost` |
| `src/services.ts` | The services handlers get (`CoreServices`), principals, leaves, sessions, images, `ServiceError` |
| `src/events.ts` | The events and their data |

The host that loads and runs extensions is in the server, at `apps/server/src/extensions/`, and so are its tests.
