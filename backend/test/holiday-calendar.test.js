import test from 'node:test';
import assert from 'node:assert/strict';
import { expandHolidayDates, holidaysForBranch } from '../src/lib/holiday-calendar.js';

test('expands single and multi-day holidays within the payroll period', () => {
  const days = expandHolidayDates([
    { holidayDate: '2026-12-02T00:00:00.000Z' },
    { holidayDate: '2026-12-30T00:00:00.000Z', endDate: '2027-01-02T00:00:00.000Z' },
  ], new Date('2026-12-01T00:00:00.000Z'), new Date('2027-01-01T00:00:00.000Z'));
  assert.equal(days.size, 3);
  assert.ok(days.has(new Date('2026-12-02T00:00:00.000Z').getTime()));
  assert.ok(days.has(new Date('2026-12-30T00:00:00.000Z').getTime()));
  assert.ok(days.has(new Date('2026-12-31T00:00:00.000Z').getTime()));
});

test('ignores invalid or reversed holiday ranges', () => {
  const days = expandHolidayDates([{ holidayDate: '2026-12-10', endDate: '2026-12-01' }], new Date('2026-12-01'), new Date('2027-01-01'));
  assert.equal(days.size, 0);
});

test('branch holidays apply only to their branch while company-wide holidays apply to all', () => {
  const rows = [
    { id: 1, branchId: null },
    { id: 2, branchId: 10 },
    { id: 3, branchId: 20 },
  ];
  assert.deepEqual(holidaysForBranch(rows, 10).map((row) => row.id), [1, 2]);
  assert.deepEqual(holidaysForBranch(rows, 20).map((row) => row.id), [1, 3]);
  assert.deepEqual(holidaysForBranch(rows, null).map((row) => row.id), [1]);
});
