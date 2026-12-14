import test from "node:test";
import assert from "node:assert/strict";
import { getPayrollRecalculationBlock } from "../src/lib/payroll-recalculation-guard.js";

test("allows an unapproved payroll period with no payment history to be recalculated", () => {
  assert.equal(getPayrollRecalculationBlock({ periodStatus: "PROCESSED", payment: null }), null);
});

test("blocks recalculation after HR or Admin approval and after payment", () => {
  for (const periodStatus of ["HR_APPROVED", "ADMIN_APPROVED", "PAID", "LOCKED"]) {
    assert.match(getPayrollRecalculationBlock({ periodStatus, payment: null }), /cannot be recalculated/);
  }
  assert.match(getPayrollRecalculationBlock({ periodStatus: "PROCESSED", payment: { id: 71, status: "FAILED" } }), /Payment #71/);
  assert.match(getPayrollRecalculationBlock({ periodStatus: "PROCESSED", payment: { id: 72, status: "REVERSED" } }), /preserve financial history/);
});
