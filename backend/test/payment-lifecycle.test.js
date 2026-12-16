import test from "node:test";
import assert from "node:assert/strict";
import { calculatePaymentBalance, canReversePayment, canVerifyPayment, canReconcilePayment, isPaymentSettledForPayroll, requiredPaymentVerifierRole, disputeOutcomeStatus, emailRetryPlan } from "../src/lib/payment-lifecycle.js";

test("payment coverage ignores failed and reversed records but retains partial settlements", () => {
  assert.deepEqual(calculatePaymentBalance(1000, [
    { amount: 300, status: "RECONCILED" }, { amount: 200, status: "PROCESSING" },
    { amount: 100, status: "FAILED" }, { amount: 400, status: "REVERSED" },
  ]), { covered: 500, remaining: 500 });
});

test("payment coverage never returns a negative balance", () => {
  assert.equal(calculatePaymentBalance(100, [{ amount: 150, status: "VERIFIED" }]).remaining, 0);
});

test("only settled or disputed payment states can be reversed", () => {
  for (const state of ["VERIFIED", "EMPLOYEE_CONFIRMED", "RECONCILED", "DISPUTED"]) assert.equal(canReversePayment(state), true);
  for (const state of ["PROCESSING", "EVIDENCE_SUBMITTED", "FAILED", "REVERSED"]) assert.equal(canReversePayment(state), false);
});

test("dispute outcomes map to retained payment states", () => {
  assert.equal(disputeOutcomeStatus("PAYMENT_CONFIRMED"), "VERIFIED");
  assert.equal(disputeOutcomeStatus("PAYMENT_FAILED"), "FAILED");
  assert.equal(disputeOutcomeStatus("REPLACEMENT_REQUIRED"), "REVERSED");
  assert.throws(() => disputeOutcomeStatus("IGNORE"));
});

test("notification email retry backs off and stops after eight attempts", () => {
  const now = new Date("2026-12-12T00:00:00Z");
  assert.equal(emailRetryPlan(1, now).nextAttemptAt.toISOString(), "2026-12-12T00:02:00.000Z");
  assert.equal(emailRetryPlan(4, now).nextAttemptAt.toISOString(), "2026-12-12T00:16:00.000Z");
  assert.deepEqual(emailRetryPlan(8, now), { status: "FAILED", nextAttemptAt: null });
});

test('payment evidence verification allows Admin or HR but never the initiator', () => {
  assert.equal(requiredPaymentVerifierRole('ADMIN'), 'PAYROLL_MANAGER');
  assert.equal(requiredPaymentVerifierRole('PAYROLL_MANAGER'), 'ADMIN');
  assert.equal(requiredPaymentVerifierRole('HR'), null);
  assert.equal(canVerifyPayment({ initiatedById: 1, initiatorRole: 'PAYROLL_MANAGER', verifierId: 2, verifierRole: 'HR' }), true);
  assert.equal(canVerifyPayment({ initiatedById: 1, initiatorRole: 'PAYROLL_MANAGER', verifierId: 2, verifierRole: 'ADMIN' }), true);
  assert.equal(canVerifyPayment({ initiatedById: 1, initiatorRole: 'ADMIN', verifierId: 1, verifierRole: 'HR' }), false);
  assert.equal(canVerifyPayment({ initiatedById: 1, initiatorRole: 'ADMIN', verifierId: 2, verifierRole: 'HR' }), true);
  assert.equal(canVerifyPayment({ initiatedById: 1, initiatorRole: 'PAYROLL_MANAGER', verifierId: 1, verifierRole: 'ADMIN' }), false);
  assert.equal(canVerifyPayment({ initiatedById: 1, initiatorRole: 'PAYROLL_MANAGER', verifierId: 2, verifierRole: 'EMPLOYEE' }), false);
});

test('employee confirmation is required before reconciliation and payroll settlement', () => {
  assert.equal(canReconcilePayment('VERIFIED'), false);
  assert.equal(canReconcilePayment('EMPLOYEE_CONFIRMED'), true);
  assert.equal(canReconcilePayment('RECONCILED'), false);
  assert.equal(isPaymentSettledForPayroll('VERIFIED'), false);
  assert.equal(isPaymentSettledForPayroll('EMPLOYEE_CONFIRMED'), true);
  assert.equal(isPaymentSettledForPayroll('RECONCILED'), true);
});
