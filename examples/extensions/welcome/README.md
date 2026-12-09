# Welcome

Welcome gives a Glade server a sign-in. Glade ships with none of its own, so any SSH key that reaches a server can use it. With this extension, a new key has to pick a username and a password before it can do anything else.

It is an example and is not meant for production. It's here to show how little an extension needs to decide who uses your server, and to be a good starting point for your own.

## What you see

Add the server to Rex with a key it hasn't seen, and you get one session, called **Welcome to Glade**. Open it and it asks for a username and a password:

- **A new username** makes an account with that password.
- **A username that exists** needs its password. Get it wrong and it asks again.

After that it offers to create your first leaf. Say yes, give it a name, and the leaf shows up in your session list in Rex. Press Enter and the welcome session closes for good. From then on every **New Session** on the host is a new leaf, as it is without the extension.

Until a key has signed in, it can't open any other session or create a leaf.

## What it doesn't do

- **It doesn't protect the HTTP API.** Glade takes everyone who reaches the API as the operator, and this extension doesn't change that. Keep the API on a network you trust.
- **It doesn't share leaves between keys.** A leaf belongs to the key that made it. Sign in to the same username from two computers and each has its own leaves. To share them, use the same key on both.
- **It doesn't limit who signs up.** Anyone who can connect can make an account, and there's no password reset, lockout or rate limit.

## Using it

List it under `extensions` in `server()`. Every setting is optional.

```ts
extensions: [
  {
    module: "/path/to/examples/extensions/welcome/index.ts",
    config: {
      image: "glade-welcome:dev",        // the welcome image; this is the default
      provider: "docker",                // which provider runs the welcome leaf; default: your first
      size: { cpu: 1, memoryMb: 512 },   // how big the welcome leaf is
      database: ".data/welcome.sqlite",  // where accounts are kept; default: glade-welcome.sqlite
    },
  },
],
```

`glade.config.example.ts` already lists it, and `pnpm dev:setup` builds its image, so a fresh checkout has it on.

### The image

The welcome session is a small TypeScript program in `image/welcome/`. It runs in its own image, built from `image/Dockerfile` on `node:26-alpine`. Build it into the Docker engine your server uses:

```sh
pnpm --filter @glade/example-welcome image:build   # → glade-welcome:dev
GLADE_WELCOME_IMAGE=my/welcome:1 pnpm --filter @glade/example-welcome image:build
```

Glade turns it into a leaf image the first time a welcome leaf is made, and again whenever the image changes. If the image only exists in your local engine, set `registry: "local"` in `server()` and use a provider that reads that engine.

## How it works

The extension does four things, and each one is a piece of the extension API you can reuse:

- **It makes a leaf when a key connects.** In `caller.connect`, a key that hasn't signed in gets a leaf named `welcome`, from the welcome image, with one session recorded on it. Nothing boots yet. The leaf starts when you open the session, the same way any sleeping leaf wakes.
- **It refuses everything else.** `session.create` and `leaf.create` both throw `Denied` for a key that hasn't signed in, and Rex shows the message. The one leaf it lets through is the welcome leaf it's making itself. If you closed the welcome session, asking for a new session brings it back.
- **It adds its own routes** under `/v1/x/welcome`. `status` says who the key is signed in as, `sign-in` takes a username and a password, and `finish` removes the welcome leaf. They're only for a leaf's owner, so the operator can't call them.
- **It keeps its own data.** It keeps usernames, scrypt password hashes with a salt each, and which username each key signed in as, in one SQLite file. `users.ts` reads and writes it with Node's built-in `node:sqlite`. Glade stores nothing for an extension.

The program in the leaf never sees a token. It calls the API through the agent's local socket, `/run/glade/cli.sock`, the same way the `glade` command does, and the server already knows which leaf is calling and whose it is. That's also how it creates your first leaf. It calls Glade's own routes as you, with `POST /v1/leaves`, then start, then a session.

A few things it takes care of along the way:

- **Rex connects more than once at a time.** Connects for the same key share one attempt, so you get one welcome leaf with one session, not four.
- **A welcome leaf that went to sleep after its program ran is replaced** the next time the key connects, since waking it would give you a plain shell and not the program.
- **A welcome leaf that couldn't be made is replaced too.** If its image didn't build, the replacement tries the build again.
- **Opening the session is what waits** for the image to build and the leaf to boot. A Docker leaf is up in about 0.3 s once the image is built. The first open after a new image takes longer, so from the CLI give `rex` a longer `--timeout`.

## Tests

- `test/welcome.test.ts` runs the extension in the server's real extension host and leaves, on a provider with no compute. It covers what a new key gets, what it's refused, signing in from one key and from a second, a wrong password, finish, and the config.
- `test/program.test.ts` runs the welcome program against the server's API from a leaf, with a scripted terminal.
- `tests/welcome.test.ts`, at the root, runs all of it on Docker with the real image. It connects, opens the session, signs in, creates a first leaf, then signs in from a second key. `pnpm test:docker` runs it.

See [packages/core](../../../packages/core/README.md) for the full extension API.
