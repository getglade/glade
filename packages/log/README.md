# @glade/log

Glade logs through [LogTape](https://logtape.org). Every package and app gets its logger from here, so they all print the same way.

```ts
import { getLogger } from "@glade/log";

const log = getLogger("tunnel");                       // category glade.tunnel
log.info("Leaf {leafId} connected in {ms}ms", { leafId, ms });
const leafLog = log.with({ leafId, owner });           // adds context to every record
```

A package gets its logger at module level and never takes one as a parameter. LogTape prints nothing until an app calls `setupLogging()`, so a package stays quiet when it's used as a library.

| Variable | |
| --- | --- |
| `LOG_LEVEL` | `trace`, `debug`, `info` (default), `warning`, `error`, `fatal` |
| `LOG_FORMAT` | `pretty` prints one line per record, with unused properties as `key=value`. It's the default in a terminal. `json` prints one object per line, and is the default otherwise. |
