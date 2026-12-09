/**
 * Logging for every package and app, on LogTape (https://logtape.org).
 *
 * Packages get a logger at module level and never take one as a parameter:
 *
 *   const log = getLogger("tunnel");
 *   log.info("Leaf {leafId} connected", { leafId });
 *   const leafLog = log.with({ leafId, owner });   // context on every record
 *
 * Nothing is printed until the app calls setupLogging() (LogTape is silent when unconfigured), so
 * packages stay quiet when used as libraries.
 *
 *   LOG_LEVEL   trace | debug | info (default) | warning | error | fatal
 *   LOG_FORMAT  pretty (default in a terminal) | json (one JSON object per line; default otherwise)
 */
import { Console } from "node:console";
import { inspect, styleText } from "node:util";
import {
  configureSync,
  getConsoleSink,
  getJsonLinesFormatter,
  getLogger as getLogTapeLogger,
  parseLogLevel,
  type LogLevel,
  type LogRecord,
  type Logger,
  type TextFormatter,
} from "@logtape/logtape";

export type { Logger, LogLevel, LogRecord };

/** Every logger's category starts with this. */
export const ROOT = "glade";

/** A logger for one part of the system, e.g. getLogger("gateway", "control"). */
export function getLogger(...category: string[]): Logger {
  return getLogTapeLogger([ROOT, ...category]);
}

export type LogFormat = "pretty" | "json";

export interface LoggingOptions {
  level?: LogLevel;
  format?: LogFormat;
  to?: "stdout" | "stderr";
}

/** Configure output once, at app startup. Options override LOG_LEVEL and LOG_FORMAT. */
export function setupLogging(opts: LoggingOptions = {}) {
  const envLevel = process.env.LOG_LEVEL;
  const level = opts.level ?? (envLevel ? parseLogLevel(envLevel) : "info");
  const stream = opts.to === "stderr" ? process.stderr : process.stdout;
  const format =
    opts.format ?? (process.env.LOG_FORMAT as LogFormat | undefined) ?? (stream.isTTY ? "pretty" : "json");
  const formatter =
    format === "json"
      ? getJsonLinesFormatter({ properties: "flatten", message: "rendered" })
      : prettyFormatter(!!stream.isTTY);
  const sink =
    opts.to === "stderr"
      ? getConsoleSink({ formatter, console: new Console({ stdout: stream, stderr: stream }) })
      : getConsoleSink({ formatter });

  configureSync({
    reset: true,
    sinks: { console: sink },
    loggers: [
      { category: ROOT, lowestLevel: level, sinks: ["console"] },
      { category: ["logtape", "meta"], lowestLevel: "warning", sinks: ["console"] },
    ],
  });
}

const LEVEL: Record<LogLevel, [string, Parameters<typeof styleText>[0]]> = {
  trace: ["TRACE", "gray"],
  debug: ["DEBUG", "gray"],
  info: ["INFO ", "green"],
  warning: ["WARN ", "yellow"],
  error: ["ERROR", "red"],
  fatal: ["FATAL", ["red", "bold"]],
};

/**
 * One line per record: time, level, category, the message with its values filled in, then any
 * properties the message didn't use (such as context from logger.with()) as key=value. An error
 * property's stack follows on its own lines.
 */
function prettyFormatter(color: boolean): TextFormatter {
  const paint = (style: Parameters<typeof styleText>[0], s: string) => {
    return color ? styleText(style, s) : s;
  };

  return (record: LogRecord) => {
    const time = new Date(record.timestamp).toISOString().slice(11, 23);
    const [label, style] = LEVEL[record.level];
    const skipRoot = record.category[0] === ROOT ? 1 : 0;
    const category = record.category.slice(skipRoot).join(".") || ROOT;
    const parts = record.message.map((part, i) => (i % 2 === 0 ? String(part) : value(part)));
    const message = parts.join("");

    const raw = typeof record.rawMessage === "string" ? record.rawMessage : record.rawMessage.join("");
    let error: Error | undefined;
    const extras: string[] = [];
    for (const [key, v] of Object.entries(record.properties)) {
      if (v instanceof Error && !error) {
        error = v;
      }
      if (raw.includes(`{${key}}`)) {
        continue;
      }
      const shown = v instanceof Error ? quote(v.message) : quote(value(v));
      extras.push(`${key}=${shown}`);
    }

    const timeAndLevel = `${paint("gray", time)} ${paint(style, label)}`;
    let line = `${timeAndLevel} ${paint("cyan", category.padEnd(9))} ${message}`;
    if (extras.length) {
      line += `  ${paint("gray", extras.join(" "))}`;
    }
    const showsStack = record.level === "error" || record.level === "fatal" || record.level === "debug";
    if (error?.stack && showsStack) {
      const frames = error.stack.split("\n").slice(1).join("\n");
      line += "\n" + paint("gray", frames);
    }
    return line + "\n";
  };
}

function value(v: unknown): string {
  if (typeof v === "string") {
    return v;
  }
  if (v instanceof Error) {
    return v.message;
  }
  return inspect(v, { breakLength: Infinity, depth: 3 });
}

function quote(s: string): string {
  return s === "" || /[\s"=]/.test(s) ? JSON.stringify(s) : s;
}
