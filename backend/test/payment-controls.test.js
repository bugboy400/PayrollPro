import test from "node:test";
import assert from "node:assert/strict";
import { canAuthorizePaymentReversal, canEditPaymentReference, validatePaymentVerificationChecks, REQUIRED_PAYMENT_VERIFICATION_CHECKS } from "../src/lib/payment-controls.js";

test("only Admin may authorize payment reversal", () => {
  assert.equal(canAuthorizePaymentReversal("ADMIN"), true);
  assert.equal(canAuthorizePaymentReversal("HR"), false);
  assert.equal(canAuthorizePaymentReversal("PAYROLL_MANAGER"), false);
  assert.equal(canAuthorizePaymentReversal("EMPLOYEE"), false);
});

test("verification checklist requires all core independent checks", () => {
  assert.equal(validatePaymentVerificationChecks([]).ok, false);
  assert.equal(validatePaymentVerificationChecks(REQUIRED_PAYMENT_VERIFICATION_CHECKS).ok, true);
  assert.equal(validatePaymentVerificationChecks([...REQUIRED_PAYMENT_VERIFICATION_CHECKS, "OTHER"], "checked further records").ok, true);
  assert.equal(validatePaymentVerificationChecks([...REQUIRED_PAYMENT_VERIFICATION_CHECKS, "OTHER"], "short").ok, false);
  assert.equal(validatePaymentVerificationChecks([...REQUIRED_PAYMENT_VERIFICATION_CHECKS, "INVALID"]).ok, false);
  assert.equal(validatePaymentVerificationChecks(undefined).ok, true); // legacy clients remain compatible
});

test("payment references lock after receipt confirmation, reconciliation, failure or reversal", () => {
  assert.equal(canEditPaymentReference("PROCESSING"), true);
  assert.equal(canEditPaymentReference("EVIDENCE_SUBMITTED"), true);
  for (const status of ["EMPLOYEE_CONFIRMED", "RECONCILED", "FAILED", "REVERSED"]) assert.equal(canEditPaymentReference(status), false);
});
