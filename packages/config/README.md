# @glade/config

Glade keeps all of its settings in one TypeScript module. It's `glade.config.ts` at the repository root, or the file `GLADE_CONFIG` names. Its default export is `defineConfig({ server, gateway })`.

```ts
import { defineConfig } from "@glade/config";

export default defineConfig({
  server: async () => ({ internalToken, databaseUrl, providers, extensions, … }),  // ServerSettings
  gateway: async () => ({ internalToken, providers, idle, … }),                   // GatewaySettings
});
```

Both processes import the file, but each calls only its own function. The server calls `server()` through `loadServerConfig`, and the gateway calls `gateway()` through `loadGatewayConfig`. Each checks only its own settings and fills in the defaults. That means:

- **Fetch secrets inside the function that needs them.** Code at the top of the file runs in both processes, the gateway included.
- **Name extensions and providers by absolute path, and never import them.** The server imports each extension when it loads it, and the gateway never does.
- **Share what both processes need as plain values.** The providers, the internal token and the listeners the other side dials can live at the top of the file and be used by both functions.

Extensions and provider modules are trusted and run in the process that loads them, so their settings, secrets included, go in their `config`. An executable provider is the exception. It runs as a child process, and the `secrets` on its entry are its whole environment besides `PATH` and `HOME`.

`glade.config.example.ts` at the root is a working local setup. Every setting is documented on `ServerSettings` and `GatewaySettings` in `src/index.ts`. `pnpm dev:reset` calls both functions and checks every port they name before it resets.
