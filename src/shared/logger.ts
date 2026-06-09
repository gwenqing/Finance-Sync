export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LoggerContext {
  service: string;
  request_id?: string;
  trace_id?: string;
}

type LogFields = Record<string, unknown>;

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function configuredLevel(): LogLevel {
  const value = process.env.LOG_LEVEL;
  if (value === "debug" || value === "info" || value === "warn" || value === "error") {
    return value;
  }
  return "info";
}

export class Logger {
  constructor(private readonly context: LoggerContext) {}

  debug(message: string, fields: LogFields = {}): void {
    this.write("debug", message, fields);
  }

  info(message: string, fields: LogFields = {}): void {
    this.write("info", message, fields);
  }

  warn(message: string, fields: LogFields = {}): void {
    this.write("warn", message, fields);
  }

  error(message: string, fields: LogFields = {}): void {
    this.write("error", message, fields);
  }

  private write(level: LogLevel, message: string, fields: LogFields): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[configuredLevel()]) return;

    const line = {
      timestamp: new Date().toISOString(),
      level,
      message,
      ...this.context,
      ...fields,
    };

    const output = JSON.stringify(line);
    if (level === "error") {
      console.error(output);
    } else {
      console.log(output);
    }
  }
}

export function createLogger(context: LoggerContext): Logger {
  return new Logger(context);
}
