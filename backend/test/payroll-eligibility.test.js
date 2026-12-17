import test from "node:test";
import assert from "node:assert/strict";
import { partitionRegularPayrollEmployees, selectUnprocessedPayrollEmployees, validatePayrollEmployeeSelection } from "../src/lib/payroll-eligibility.js";

test("inactive linked login accounts are blocked without changing employment status", () => {
  const employees = [
    { id: 1, status: "ACTIVE", user: { isActive: true } },
    { id: 2, status: "ACTIVE", user: { isActive: false } },
    { id: 3, status: "ACTIVE", user: null },
    { id: 4, status: "TERMINATED", user: { isActive: true } },
  ];
  const result = partitionRegularPayrollEmployees(employees);
  assert.deepEqual(result.eligible.map((x) => x.id), [1, 3]);
  assert.deepEqual(result.blocked.map((x) => x.id), [2]);
  assert.equal(employees[1].status, "ACTIVE");
});

test("selection must contain at least one currently eligible employee", () => {
  assert.equal(validatePayrollEmployeeSelection([], [1]).valid, false);
  assert.equal(validatePayrollEmployeeSelection([2], [1]).valid, false);
  assert.deepEqual(validatePayrollEmployeeSelection([1, "1"], [1]), { valid: true, employeeIds: [1] });
});

test("incremental payroll batches select only employees without an existing period record", () => {
  assert.deepEqual(selectUnprocessedPayrollEmployees([1, 2, 3, 4], [1]), [2, 3, 4]);
  assert.deepEqual(selectUnprocessedPayrollEmployees([1, 2], [1, 2]), []);
});
