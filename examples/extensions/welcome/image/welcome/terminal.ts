import { spawnSync } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { Canceled, type Style, type WelcomeUI } from "./flow.ts";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * Writes lines with a two-space margin, and one status line that redraws in place on a terminal (a
 * spinner and the time since it appeared) until the next line ends it. Reads answers a line at a
 * time, in the terminal's own line mode, so Ctrl-C reaches the program as SIGINT.
 */
export class Terminal implements WelcomeUI {
  private readonly out: NodeJS.WriteStream;
  private readonly tty: boolean;
  private readonly style: Style;
  private readonly lines: string[] = [];
  private readonly readers: { resolve: (line: string) => void; reject: (e: Error) => void }[] = [];
  private readonly input: Interface;
  private ended = false;
  private statusNow = "";
  private since = 0;
  private frame = 0;
  private timer: NodeJS.Timeout | undefined;
  private lastPlain = "";

  constructor(stdin: NodeJS.ReadStream, out: NodeJS.WriteStream, tty: boolean, style: Style) {
    this.out = out;
    this.tty = tty;
    this.style = style;
    this.input = createInterface({ input: stdin, terminal: false });
    this.input.on("line", (line) => {
      const reader = this.readers.shift();
      if (reader) {
        reader.resolve(line);
      } else {
        this.lines.push(line);
      }
    });
    this.input.on("close", () => {
      this.ended = true;
      for (const reader of this.readers.splice(0)) {
        reader.reject(new Canceled());
      }
    });
  }

  say(line: string): void {
    this.endStatus();
    this.out.write(`  ${line}\n`);
  }

  async ask(question: string): Promise<string> {
    const answer = await this.readLine(question);
    return answer.trim();
  }

  /** On a terminal, turns its echo off while the answer is typed (`stty`, since it stays in line mode). */
  async askSecret(question: string): Promise<string> {
    this.echo(false);
    try {
      return await this.readLine(question);
    } finally {
      this.echo(true);
      if (this.tty) {
        this.out.write("\n");
      }
    }
  }

  private echo(on: boolean): void {
    if (this.tty) {
      spawnSync("stty", [on ? "echo" : "-echo"], { stdio: ["inherit", "ignore", "ignore"] });
    }
  }

  private async readLine(question: string): Promise<string> {
    this.endStatus();
    this.out.write(`  ${question}`);

    const waiting = this.lines.shift();
    if (waiting !== undefined) {
      return waiting;
    }
    if (this.ended) {
      throw new Canceled();
    }
    return new Promise<string>((resolve, reject) => {
      this.readers.push({ resolve, reject });
    });
  }

  status(line: string): void {
    if (!this.tty) {
      if (line !== this.lastPlain) {
        this.lastPlain = line;
        this.out.write(`  ${line}\n`);
      }
      return;
    }

    if (this.timer === undefined) {
      this.since = Date.now();
      this.out.write("\x1b[?25l");
      this.timer = setInterval(() => this.draw(), 100);
    }
    this.statusNow = line;
    this.draw();
  }

  endStatus(): void {
    this.lastPlain = "";
    if (this.timer === undefined) {
      return;
    }
    clearInterval(this.timer);
    this.timer = undefined;
    this.out.write("\r\x1b[2K\x1b[?25h");
  }

  close(): void {
    this.endStatus();
    this.input.close();
  }

  private draw(): void {
    this.frame = (this.frame + 1) % SPINNER.length;
    const elapsed = Math.floor((Date.now() - this.since) / 1000);
    const clock = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;

    let text = this.statusNow;
    const columns = this.out.columns > 0 ? this.out.columns : 80;
    const fits = columns - 2 - 3 - clock.length;
    const chars = [...text];
    if (chars.length > fits && fits > 1) {
      text = chars.slice(0, fits - 1).join("") + "…";
    }
    const s = this.style;
    const spinner = s.dim === "" ? SPINNER[this.frame] : s.dim + SPINNER[this.frame] + s.reset;
    const shownClock = s.dim === "" ? clock : s.dim + clock + s.reset;
    this.out.write(`\r\x1b[2K  ${spinner} ${text} ${shownClock}`);
  }
}
