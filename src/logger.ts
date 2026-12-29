import { Logger } from "homebridge";

/** The least serious kind of line that is shown (#56). */
export const LOG_LEVELS = ["info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** A saved value nobody recognises must not hide anything. */
function normalizeLogLevel(value: unknown): LogLevel {
  return LOG_LEVELS.find((level) => level === value) ?? "info";
}

/**
 * Decorates the Homebridge logger to only log debug messages when debug mode
 * is enabled, and to hold back what the user asked not to see.
 *
 * A line below the chosen level goes out as a debug line instead of being
 * dropped, so Homebridge's own debug setting still brings it back when a
 * problem has to be looked into. Debug mode shows everything as it is.
 */
export default class RoborockPlatformLogger {
  private readonly shown: LogLevel;

  constructor(
    private readonly logger: Logger,
    private readonly debugMode: boolean,
    logLevel?: unknown
  ) {
    this.shown = debugMode ? "info" : normalizeLogLevel(logLevel);
  }

  private write(level: LogLevel, messages: unknown[]): void {
    const show = LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(this.shown);
    for (const message of messages) {
      this.logger[show ? level : "debug"](message as string);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  debug(...messages: any[]) {
    if (this.debugMode) {
      for (const message of messages) {
        this.logger.debug(message);
      }
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  info(...messages: any[]) {
    this.write("info", messages);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  warn(...messages: any[]) {
    this.write("warn", messages);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  error(...messages: any[]) {
    this.write("error", messages);
  }
}
