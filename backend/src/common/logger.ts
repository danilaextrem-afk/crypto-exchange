/**
 * Structured JSON logger with automatic redaction of secrets. Never pass raw request headers or
 * the config object to it; even if you do, sensitive keys are masked.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export interface Logger {
  debug(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
// «token», «sessionToken», «refresh_token» are secrets; counters such as «inputTokens» are not.
// LIVE trading: venue key material, request signature headers and sealed credentials.
const SENSITIVE_KEY = /(secret|token$|authorization|password|passwd|api[-_]?key|cookie|private[-_]?key|signature|x-bapi-|bapi[-_]?sign|sealed|credentials$|^sign$)/i;

/**
 * LIVE trading: exact secret VALUES that must never appear in a log line, whatever key or message
 * carries them (e.g. a venue API secret while a request is in flight). Registered by the owner of the
 * secret, removed when it is no longer held. Strings of 12+ characters only (short ones would mask noise).
 */
const SECRET_VALUES = new Set<string>();
export function registerSecretValue(value: string): void {
  if (value.length >= 12) SECRET_VALUES.add(value);
}
export function unregisterSecretValue(value: string): void {
  SECRET_VALUES.delete(value);
}
function scrub(text: string): string {
  if (SECRET_VALUES.size === 0) return text;
  let out = text;
  for (const secret of SECRET_VALUES) if (out.includes(secret)) out = out.split(secret).join('[REDACTED]');
  return out;
}
const MAX_STRING = 500;
const MAX_DEPTH = 4;

export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const clean = scrub(value);
    return clean.length > MAX_STRING ? `${clean.slice(0, MAX_STRING)}…[truncated]` : clean;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value instanceof Error) {
    const code = (value as { code?: unknown }).code;
    return { name: value.name, message: redact(value.message, depth + 1), ...(typeof code === 'string' ? { code } : {}) };
  }
  if (depth >= MAX_DEPTH) return '[max depth]';
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redact(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? '[REDACTED]' : redact(inner, depth + 1);
    }
    return out;
  }
  return String(value);
}

export interface LoggerOptions {
  readonly level: LogLevel;
  readonly sink?: (line: string) => void;
  readonly bindings?: Record<string, unknown>;
  readonly now?: () => number;
}

export function createLogger(options: LoggerOptions): Logger {
  const sink = options.sink ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => Date.now());
  const threshold = LEVEL_ORDER[options.level];
  const bindings = options.bindings ?? {};

  const write = (level: Exclude<LogLevel, 'silent'>, message: string, context?: Record<string, unknown>): void => {
    if (LEVEL_ORDER[level] < threshold) return;
    const record = {
      time: new Date(now()).toISOString(),
      level,
      msg: scrub(message),
      ...(redact(bindings) as object),
      ...(context ? (redact(context) as object) : {}),
    };
    sink(JSON.stringify(record));
  };

  return {
    debug: (m, c) => write('debug', m, c),
    info: (m, c) => write('info', m, c),
    warn: (m, c) => write('warn', m, c),
    error: (m, c) => write('error', m, c),
    child: (extra) => createLogger({ ...options, bindings: { ...bindings, ...extra } }),
  };
}

export const silentLogger: Logger = createLogger({ level: 'silent' });
