import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePermissionCodes } from '../src/lib/permissions.js';

test('role defaults are retained when no user override exists', () => {
  assert.deepEqual(
    resolvePermissionCodes({ defaultCodes: ['EMPLOYEE_VIEW', 'LEAVE_VIEW'] }),
    ['EMPLOYEE_VIEW', 'LEAVE_VIEW'],
  );
});

test('an explicit grant adds a permission outside the role defaults', () => {
  assert.deepEqual(
    resolvePermissionCodes({
      defaultCodes: ['EMPLOYEE_VIEW'],
      overrides: [{ code: 'EMPLOYEE_CREATE', granted: true }],
    }),
    ['EMPLOYEE_VIEW', 'EMPLOYEE_CREATE'],
  );
});

test('an explicit revocation removes a role-default permission', () => {
  assert.deepEqual(
    resolvePermissionCodes({
      defaultCodes: ['EMPLOYEE_VIEW', 'PAYROLL_VIEW'],
      overrides: [{ code: 'PAYROLL_VIEW', granted: false }],
    }),
    ['EMPLOYEE_VIEW'],
  );
});

test('admin-only permissions cannot be inherited or granted to non-admin users', () => {
  assert.deepEqual(
    resolvePermissionCodes({
      defaultCodes: ['EMPLOYEE_VIEW', 'USER_CREATE'],
      overrides: [{ code: 'USER_DEACTIVATE', granted: true }],
      adminOnlyCodes: ['USER_CREATE', 'USER_DEACTIVATE'],
    }),
    ['EMPLOYEE_VIEW'],
  );
});

test('administrators receive the complete permission registry', () => {
  assert.deepEqual(
    resolvePermissionCodes({
      defaultCodes: [],
      isAdmin: true,
      allCodes: ['EMPLOYEE_VIEW', 'USER_CREATE', 'PERMISSION_GRANT'],
    }),
    ['EMPLOYEE_VIEW', 'USER_CREATE', 'PERMISSION_GRANT'],
  );
});
