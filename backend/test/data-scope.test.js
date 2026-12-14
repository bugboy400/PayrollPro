import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPayrollRecordWhere, buildReportWhere } from '../src/lib/data-scope.js';

test('employee payroll scope remains own-only even if payroll permissions are granted', () => {
  assert.deepEqual(buildPayrollRecordWhere({ role: 'EMPLOYEE', employeeId: 17 }), { employeeId: 17 });
});

test('unlinked employee accounts cannot receive organization-wide payroll rows', () => {
  assert.deepEqual(buildPayrollRecordWhere({ role: 'EMPLOYEE', employeeId: null }), { employeeId: -1 });
});

test('non-employee users with a payroll permission can view organization payroll', () => {
  for (const role of ['ADMIN', 'HR', 'PAYROLL_MANAGER', 'FINANCE_MANAGER']) {
    assert.deepEqual(buildPayrollRecordWhere({ role, employeeId: 17 }), {});
  }
});

test('employee report search is ANDed with ownership scope', () => {
  const where = buildReportWhere({ role: 'EMPLOYEE', userId: 42, query: 'payroll' });
  assert.deepEqual(where, {
    AND: [
      { reporterId: 42 },
      { OR: [
        { reportCode: { contains: 'payroll', mode: 'insensitive' } },
        { subject: { contains: 'payroll', mode: 'insensitive' } },
        { category: { contains: 'payroll', mode: 'insensitive' } },
      ] },
      { OR: [{ isConfidential: false }, { isConfidential: true, reporterId: 42 }] },
    ],
  });
});

test('assigned employee report scope includes own and assigned reports without losing search scope', () => {
  const where = buildReportWhere({ role: 'EMPLOYEE', userId: 42, hasAssignedAccess: true, query: 'leave' });
  assert.equal(where.AND.length, 3);
  assert.deepEqual(where.AND[0], { OR: [{ reporterId: 42 }, { assignedToId: 42 }] });
  assert.ok(where.AND[1].OR);
  assert.deepEqual(where.AND[2], { OR: [{ isConfidential: false }, { isConfidential: true, reporterId: 42 }] });
});

test('non-HR/Admin users can see their own confidential reports but not other confidential reports', () => {
  for (const role of ['PAYROLL_MANAGER', 'EMPLOYEE']) {
    const where = buildReportWhere({ role, userId: 7, query: 'safety' });
    assert.ok(where.AND?.some((x) => x.OR?.some((condition) => condition.isConfidential === true && condition.reporterId === 7)));
  }
  assert.deepEqual(buildReportWhere({ role: 'PAYROLL_MANAGER', userId: 7, query: 'safety' }), {
    AND: [
      { OR: [
        { reportCode: { contains: 'safety', mode: 'insensitive' } },
        { subject: { contains: 'safety', mode: 'insensitive' } },
        { category: { contains: 'safety', mode: 'insensitive' } },
      ] },
      { OR: [{ isConfidential: false }, { isConfidential: true, reporterId: 7 }] },
    ],
  });
});
