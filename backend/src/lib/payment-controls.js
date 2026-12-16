export const REQUIRED_PAYMENT_VERIFICATION_CHECKS = Object.freeze([
  "AMOUNT_MATCHES",
  "EMPLOYEE_DETAILS_MATCH",
  "BANK_EVIDENCE_REVIEWED",
  "PAYMENT_PROCESSED",
]);

const ALLOWED_PAYMENT_VERIFICATION_CHECKS = new Set([
  ...REQUIRED_PAYMENT_VERIFICATION_CHECKS,
  "TRANSACTION_REFERENCE_MATCHES",
  "OTHER",
]);

export function validatePaymentVerificationChecks(input, note = "") {
  if (input === undefined) return { ok: true, checks: [] };
  if (!Array.isArray(input)) return { ok: false, checks: [], message: "Verification checklist must be an array." };
  const checks = [...new Set(input.map((item) => String(item).toUpperCase()))];
  if (checks.some((item) => !ALLOWED_PAYMENT_VERIFICATION_CHECKS.has(item))) {
    return { ok: false, checks, message: "One or more verification checklist items are invalid." };
  }
  if (!REQUIRED_PAYMENT_VERIFICATION_CHECKS.every((item) => checks.includes(item))) {
    return { ok: false, checks, message: "Confirm amount, employee details, bank evidence and successful processing before verification." };
  }
  if (checks.includes("OTHER") && String(note).trim().length < 8) {
    return { ok: false, checks, message: "Add a verification note when selecting Other." };
  }
  return { ok: true, checks };
}

export function canAuthorizePaymentReversal(role) {
  return role === "ADMIN";
}

export function canEditPaymentReference(status) {
  return !["EMPLOYEE_CONFIRMED", "RECONCILED", "REVERSED", "FAILED"].includes(status);
}
