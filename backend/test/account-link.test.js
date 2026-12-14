import test from 'node:test';
import assert from 'node:assert/strict';
import { employeeLinkUpdateData, canAttachUserToEmployee } from '../src/lib/account-link.js';

test('linking an existing login updates only employeeId and never overwrites its role', () => {
  assert.deepEqual(employeeLinkUpdateData(42), { employeeId: 42 });
});

test('existing Admin, HR and Payroll Manager accounts can be attached when currently unlinked', () => {
  for (const role of ['ADMIN', 'HR', 'PAYROLL_MANAGER']) {
    const user = { role, employeeId: null };
    assert.equal(canAttachUserToEmployee({ currentEmployeeId: user.employeeId, targetEmployeeId: 42 }), true);
    assert.equal(user.role, role);
  }
});

test('a login already linked to a different employee cannot be moved silently', () => {
  assert.equal(canAttachUserToEmployee({ currentEmployeeId: 7, targetEmployeeId: 42 }), false);
});

test('an idempotent link to the same employee is accepted', () => {
  assert.equal(canAttachUserToEmployee({ currentEmployeeId: 42, targetEmployeeId: 42 }), true);
});
