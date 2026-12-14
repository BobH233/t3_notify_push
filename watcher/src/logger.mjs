import { truncate } from "./util.mjs";

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const SECRET_KEY_PATTERN = /token|secret|authorization|credential|password|cookie/i;

function redactValue(key, value, depth = 0) {
  if (SECRET_KEY_PATTERN.test(key)) return "[redacted]";
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return truncate(value, 800);
  if (Array.isArray(value)) {
    if (depth > 3) return "[array]";
    return value.slice(0, 20).map((item) => redactValue(key, item, depth + 1));
  }
  if (value && typeof value === "object") {
    if (depth > 3) return "[object]";
    const result = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      if (childValue === undefined) continue;
      result[childKey] = redactValue(childKey, childValue, depth + 1);
    }
    return result;
  }
  return value;
}

export function redactFields(fields = {}) {
  const result = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    result[key] = redactValue(key, value);
  }
  return result;
}

export function createLogger({ level = "info", stdout = process.stdout, stderr = process.stderr } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const write = (stream, line) => {
    try {
      stream.write(`${line}\n`);
    } catch {
      // Logging must never crash the watcher.
    }
  };

  const log = (entryLevel, message, fields = {}) => {
    if ((LEVELS[entryLevel] ?? LEVELS.info) < threshold) return;
    const entry = {
      time: new Date().toISOString(),
      level: entryLevel,
      msg: message,
      ...redactFields(fields),
    };
    const stream = entryLevel === "warn" || entryLevel === "error" ? stderr : stdout;
    write(stream, JSON.stringify(entry));
  };

  return {
    level,
    debug: (message, fields) => log("debug", message, fields),
    info: (message, fields) => log("info", message, fields),
    warn: (message, fields) => log("warn", message, fields),
    error: (message, fields) => log("error", message, fields),
  };
}

export const silentLogger = createLogger({ level: "silent" });
