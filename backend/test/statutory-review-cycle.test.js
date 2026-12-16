import test from 'node:test';
import assert from 'node:assert/strict';
import { nextStatutoryReviewDate, validateStatutoryChangeWindow } from '../src/lib/statutory-review-cycle.js';

test('default six-month review date is calculated from assignment effective date', () => {
  assert.equal(nextStatutoryReviewDate('2026-07-15T00:00:00.000Z', 6).toISOString().slice(0, 10), '2027-01-15');
});

test('month-end review dates clamp to the last valid day', () => {
  assert.equal(nextStatutoryReviewDate('2026-08-31T00:00:00.000Z', 6).toISOString().slice(0, 10), '2027-02-28');
});

test('normal planned changes are blocked before review date and allowed on or after it', () => {
  const currentAssignment = { effectiveFrom: '2026-07-15T00:00:00.000Z' };
  assert.equal(validateStatutoryChangeWindow({ effectiveFrom: '2027-01-14T00:00:00.000Z', currentAssignment, cycleMonths: 6 }).allowed, false);
  assert.equal(validateStatutoryChangeWindow({ effectiveFrom: '2027-01-15T00:00:00.000Z', currentAssignment, cycleMonths: 6 }).allowed, true);
  assert.equal(validateStatutoryChangeWindow({ effectiveFrom: '2026-12-01T00:00:00.000Z', currentAssignment: null, cycleMonths: 6 }).allowed, true);
});
