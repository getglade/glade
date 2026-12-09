import { socketCaller } from "./api.ts";
import { Canceled, CLOSE_PROMPT, COLOR, PLAIN, SETUP_CANCELED, welcomeFlow } from "./flow.ts";
import { Terminal } from "./terminal.ts";

/** How long the program stays on the screen after it fails, so the person can read why. */
const FAILURE_PAUSE_MS = 10_000;

const call = socketCaller();
const tty = process.stdout.isTTY === true;
const style = tty && !process.env.NO_COLOR ? COLOR : PLAIN;
const term = new Terminal(process.stdin, process.stdout, tty, style);
const dim = (text: string) => (style.dim === "" ? text : style.dim + text + style.reset);
const red = (text: string) => (style.red === "" ? text : style.red + text + style.reset);

let finishing: Promise<void> | undefined;

/** Removes this leaf: the welcome session is over, however it ended. */
function finish(): Promise<void> {
  finishing ??= call("POST", "/v1/x/welcome/finish").then(
    () => undefined,
    () => undefined,
  );
  return finishing;
}

async function cancelled(): Promise<never> {
  term.say("");
  term.say(dim(SETUP_CANCELED));
  await finish();
  process.exit(0);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    void cancelled();
  });
}

if (tty) {
  process.stdout.write("\x1b]0;Welcome to Glade\x07");
  process.stdout.write("\x1b[2J\x1b[H");
}
process.stdout.write("\n");

let failure: unknown;
try {
  await welcomeFlow(call, term, style);
  await term.ask(dim(CLOSE_PROMPT));
} catch (error) {
  failure = error;
}
term.endStatus();

if (failure === undefined) {
  await finish();
  process.exit(0);
}
if (failure instanceof Canceled) {
  await cancelled();
}

term.say(red("Something went wrong: " + (failure as Error).message));
await new Promise((resolve) => setTimeout(resolve, FAILURE_PAUSE_MS));
await finish();
process.exit(1);
