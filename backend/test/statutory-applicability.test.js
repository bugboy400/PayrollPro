import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveStatutoryApplicability } from '../src/lib/statutory-applicability.js';

test('one verified applicable scheme is sufficient without an opposite-scheme record', () => {
  const result = resolveStatutoryApplicability({
    employeeId: 3,
    enabledSchemes: ['SSF', 'EPF'],
    enrollments: [{ id: 15, scheme: 'SSF', status: 'APPLICABLE', reviewStatus: 'VERIFIED' }],
  });
  assert.equal(result.applicable.length, 1);
  assert.equal(result.applicable[0].scheme, 'SSF');
});

test('when neither scheme applies, every enabled scheme needs an explicit verified outcome', () => {
  assert.throws(() => resolveStatutoryApplicability({
    employeeId: 4,
    enabledSchemes: ['SSF', 'EPF'],
    enrollments: [{ scheme: 'SSF', status: 'NOT_APPLICABLE', reviewStatus: 'VERIFIED' }],
  }), /incomplete statutory applicability/);
  const result = resolveStatutoryApplicability({
    employeeId: 4,
    enabledSchemes: ['SSF', 'EPF'],
    enrollments: [
      { scheme: 'SSF', status: 'NOT_APPLICABLE', reviewStatus: 'VERIFIED' },
      { scheme: 'EPF', status: 'EXEMPT', reviewStatus: 'VERIFIED' },
    ],
  });
  assert.equal(result.applicable.length, 0);
});

test('multiple applicable schemes and unverified outcomes remain blocked', () => {
  assert.throws(() => resolveStatutoryApplicability({ employeeId: 5, enabledSchemes: ['SSF', 'EPF'], enrollments: [
    { scheme: 'SSF', status: 'APPLICABLE', reviewStatus: 'VERIFIED' },
    { scheme: 'EPF', status: 'APPLICABLE', reviewStatus: 'VERIFIED' },
  ] }), /multiple applicable statutory schemes/);
  assert.throws(() => resolveStatutoryApplicability({ employeeId: 6, enabledSchemes: ['SSF', 'EPF'], enrollments: [
    { scheme: 'SSF', status: 'APPLICABLE', reviewStatus: 'PENDING_REVIEW' },
  ] }), /not independently verified/);
});
