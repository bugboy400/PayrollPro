const FINALIZED_STATUSES = new Set([
  "HR_APPROVED",
  "ADMIN_APPROVED",
  "PAID",
  "LOCKED",
]);

/**
 * Prevent destructive regeneration after a period has entered approval/payment,
 * or once any payment record exists (including failed/reversed records).
 * Financial history is append-only; correction belongs in an adjustment flow.
 */
export function getPayrollRecalculationBlock({ periodStatus, payment }) {
  const status = String(periodStatus || "").toUpperCase();
  if (FINALIZED_STATUSES.has(status)) {
    return `Payroll period is ${status} and cannot be recalculated.`;
  }
  if (payment?.id != null) {
    const paymentStatus = String(payment.status || "UNKNOWN").toUpperCase();
    return `Payment #${payment.id} (${paymentStatus}) exists. Recalculation is blocked to preserve financial history.`;
  }
  return null;
}
