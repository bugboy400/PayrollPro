const excludedFromCoverage = new Set(["FAILED", "REVERSED"]);
const reversibleStatuses = new Set(["VERIFIED", "EMPLOYEE_CONFIRMED", "RECONCILED", "DISPUTED"]);

export function calculatePaymentBalance(netAmount, payments = []) {
  const net = Number(netAmount);
  if (!Number.isFinite(net) || net < 0) throw new Error("Net payable amount must be a non-negative number");
  const covered = payments.reduce((sum, payment) => {
    if (excludedFromCoverage.has(String(payment.status))) return sum;
    const amount = Number(payment.amount);
    if (!Number.isFinite(amount) || amount < 0) throw new Error("Payment amount must be a non-negative number");
    return sum + amount;
  }, 0);
  return { covered, remaining: Math.max(0, net - covered) };
}

export function canReversePayment(status) {
  return reversibleStatuses.has(String(status));
}

export function disputeOutcomeStatus(outcome) {
  const map = { PAYMENT_CONFIRMED: "VERIFIED", PAYMENT_FAILED: "FAILED", REPLACEMENT_REQUIRED: "REVERSED" };
  const status = map[String(outcome).toUpperCase()];
  if (!status) throw new Error("Unsupported payment dispute outcome");
  return status;
}

export function emailRetryPlan(attempt, now = new Date()) {
  const count = Number(attempt);
  if (!Number.isInteger(count) || count < 1) throw new Error("Attempt must be a positive integer");
  if (count >= 8) return { status: "FAILED", nextAttemptAt: null };
  const delayMinutes = Math.min(24 * 60, 2 ** Math.min(count, 10));
  return { status: "RETRY", nextAttemptAt: new Date(now.getTime() + delayMinutes * 60_000) };
}

export function requiredPaymentVerifierRole(initiatorRole) {
  if (String(initiatorRole) === "ADMIN") return "PAYROLL_MANAGER";
  if (String(initiatorRole) === "PAYROLL_MANAGER") return "ADMIN";
  return null;
}

export function canVerifyPayment({ initiatedById, initiatorRole, verifierId, verifierRole }) {
  // Admin or HR may independently verify employer evidence. The initiator can
  // never verify their own payment, including an Admin emergency payment.
  return ["ADMIN", "HR"].includes(String(verifierRole)) && Number(initiatedById) !== Number(verifierId);
}

export function canReconcilePayment(status) {
  return String(status) === "EMPLOYEE_CONFIRMED";
}

export function isPaymentSettledForPayroll(status) {
  return ["EMPLOYEE_CONFIRMED", "RECONCILED"].includes(String(status));
}
