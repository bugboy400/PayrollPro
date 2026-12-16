import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStatutoryOverlapWhere } from '../src/lib/statutory-overlap.js';

test('statutory overlap checks block pending and verified assignments only', () => {
  const where = buildStatutoryOverlapWhere({ employeeId: 12, scheme: 'EPF', effectiveFrom: new Date('2026-07-01T00:00:00.000Z') });
  assert.deepEqual(where.status.in, ['PENDING', 'APPLICABLE']);
  assert.deepEqual(where.reviewStatus.in, ['PENDING_REVIEW', 'VERIFIED']);
  assert.equal(where.employeeId, 12);
  assert.equal(where.scheme, 'EPF');
});

test('statutory overlap checks preserve half-open effective date ranges and ignore rejected history', () => {
  const from = new Date('2026-07-01T00:00:00.000Z');
  const to = new Date('2026-08-01T00:00:00.000Z');
  const where = buildStatutoryOverlapWhere({ employeeId: 12, scheme: 'SSF', effectiveFrom: from, effectiveTo: to, excludeId: 7 });
  assert.equal(where.effectiveFrom.lt, to);
  assert.equal(where.OR[1].effectiveTo.gt, from);
  assert.deepEqual(where.id, { not: 7 });
  assert.equal(where.reviewStatus.in.includes('REJECTED'), false);
  assert.equal(where.reviewStatus.in.includes('RETURNED'), false);
});

test('statutory overlap query rejects invalid employee or missing scheme/date', () => {
  assert.throws(() => buildStatutoryOverlapWhere({ employeeId: 0, scheme: 'SSF', effectiveFrom: new Date() }), /employee ID/);
  assert.throws(() => buildStatutoryOverlapWhere({ employeeId: 1, scheme: '', effectiveFrom: new Date() }), /Scheme and effective start date/);
});
