import { AsyncLocalStorage } from "node:async_hooks";

const requestContext = new AsyncLocalStorage();
const SECRET_KEY = /(password|token|authorization|cookie|secret|bank.?account|account.?number|pan|tax.?id|phone|email|session|credential)/i;
const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_PATTERN = /(?<!\d)(?:\+?977[- ]?)?9[678]\d{8}(?!\d)/g;

function redact(value, key = "", depth = 0) {
  if (SECRET_KEY.test(key)) return "[REDACTED]";
  if (depth > 6) return "[TRUNCATED]";
  if (value instanceof Error) return { name: value.name, message: redactString(value.message), stack: value.stack ? redactString(value.stack) : undefined, code: value.code };
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => redact(item, "", depth + 1));
  if (value && typeof value === "object") {
    const output = {};
    for (const [childKey, childValue] of Object.entries(value).slice(0, 100)) output[childKey] = redact(childValue, childKey, depth + 1);
    return output;
  }
  if (typeof value === "bigint") return value.toString();
  return value;
}

function redactString(value) {
  return String(value)
    .replace(EMAIL_PATTERN, "[REDACTED_EMAIL]")
    .replace(PHONE_PATTERN, "[REDACTED_PHONE]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~-]+/gi, "$1[REDACTED]")
    .replace(/([?&](?:token|access_token|refresh_token|code|key|secret)=)[^&\s]+/gi, "$1[REDACTED]");
}

function write(level, args) {
  const values = args.map((item) => redact(item));
  const first = values.shift();
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    requestId: requestContext.getStore()?.requestId || null,
    message: typeof first === "string" ? first : first == null ? "" : "Structured application event",
  };
  if (first && typeof first === "object") entry.data = first;
  if (values.length) entry.data = [...(Array.isArray(entry.data) ? entry.data : entry.data ? [entry.data] : []), ...values];
  const line = JSON.stringify(entry);
  if (level === "error") process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

export const logger = Object.freeze({
  info: (...args) => write("info", args),
  warn: (...args) => write("warn", args),
  error: (...args) => write("error", args),
  debug: (...args) => { if (process.env.LOG_LEVEL === "debug") write("debug", args); },
  runWithRequestId: (requestId, callback) => requestContext.run({ requestId }, callback),
});
