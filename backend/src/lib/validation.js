const INVALID_COMMON_TLDS = new Set(["comm", "commm", "con", "cmo", "nett", "ogr", "ocm"]);

export function normalizeEmail(value) {
  return String(value ?? "").trim().toLowerCase();
}

export function validateEmail(value) {
  const email = normalizeEmail(value);
  if (!email || email.length > 254 || /\s/.test(email)) return { valid: false, message: "Enter a valid email address without spaces." };
  const parts = email.split("@");
  if (parts.length !== 2) return { valid: false, message: "Email must contain one @ symbol." };
  const [local, domain] = parts;
  if (local.length > 64 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return { valid: false, message: "Email username is not valid." };
  if (!domain || domain.length > 253 || !domain.includes(".")) return { valid: false, message: "Enter a complete email domain, such as example.com." };
  const labels = domain.split(".");
  if (labels.some((label) => !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))) return { valid: false, message: "Email domain is not valid." };
  const tld = labels.at(-1).toLowerCase();
  if (!/^[a-z]{2,63}$/i.test(tld) || INVALID_COMMON_TLDS.has(tld)) return { valid: false, message: "Email domain ending appears invalid. Check the spelling (for example, .com rather than .comm)." };
  return { valid: true, value: email };
}

export function normalizeNepalPhone(value) {
  const raw = String(value ?? "").trim();
  const digits = raw.replace(/[\s()-]/g, "");
  if (/^\+9779[678]\d{8}$/.test(digits)) return digits;
  if (/^9779[678]\d{8}$/.test(digits)) return `+${digits}`;
  if (/^9[678]\d{8}$/.test(digits)) return `+977${digits}`;
  return null;
}

export function validateNepalPan(value) {
  const pan = String(value ?? "").trim();
  return /^\d{9}$/.test(pan);
}

export function validateBankAccountNumber(value) {
  const account = String(value ?? "").replace(/[\s-]/g, "");
  return /^[A-Za-z0-9]{6,34}$/.test(account);
}

export function validateEmployeeCode(value) {
  const code = String(value ?? "").trim().toUpperCase();
  return /^[A-Z0-9]{2,12}-\d{4,}-[A-Z]{2}(?:-\d+)?$/.test(code);
}

export function parseNonNegativeAmount(value, { allowZero = true } = {}) {
  if (value === "" || value === null || value === undefined) return { valid: false, message: "Amount is required." };
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || (!allowZero && amount === 0)) return { valid: false, message: allowZero ? "Enter a valid non-negative amount." : "Amount must be greater than zero." };
  if (Math.abs(amount) > 999999999999) return { valid: false, message: "Amount exceeds the supported limit." };
  return { valid: true, value: amount };
}

export function parseStrictDate(value, field = "Date") {
  if (!value) return { valid: false, message: `${field} is required.` };
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return { valid: false, message: `${field} must be a valid date.` };
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && d.toISOString().slice(0, 10) !== value) return { valid: false, message: `${field} is not a real calendar date.` };
  return { valid: true, value: d };
}

export function validateDateRange(from, to, label = "Date range") {
  const start = parseStrictDate(from, `${label} start`);
  const end = to ? parseStrictDate(to, `${label} end`) : { valid: true, value: null };
  if (!start.valid) return start;
  if (!end.valid) return end;
  if (end.value && end.value < start.value) return { valid: false, message: `${label} end cannot be before its start.` };
  return { valid: true, start: start.value, end: end.value };
}

export function validatePercentage(value, label = "Rate") {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? { valid: true, value: n } : { valid: false, message: `${label} must be between 0 and 100 percent.` };
}

export function findOversizedText(value, path = "body", depth = 0) {
  if (depth > 12 || value == null) return null;
  if (typeof value === "string") return value.length > 10000 ? path : null;
  if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) { const found = findOversizedText(value[i], `${path}[${i}]`, depth + 1); if (found) return found; } return null; }
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) { for (const [key, item] of Object.entries(value)) { const found = findOversizedText(item, `${path}.${key}`, depth + 1); if (found) return found; } }
  return null;
}

export function trimRequestStrings(value, depth = 0) {
  if (depth > 12 || value == null) return value;
  if (typeof value === "string") return value.replace(/\u0000/g, "").trim();
  if (Array.isArray(value)) return value.map((item) => trimRequestStrings(item, depth + 1));
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, trimRequestStrings(item, depth + 1)]));
  }
  return value;
}

export function formatNepalNumber(value, decimals = 2) {
  const amount = Number(value ?? 0);
  if (!Number.isFinite(amount)) return new Intl.NumberFormat("en-IN", { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(0);
  return new Intl.NumberFormat("en-IN", { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(amount);
}
