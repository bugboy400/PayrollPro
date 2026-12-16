import test from 'node:test';
import assert from 'node:assert/strict';
import { getFiscalYearLabel } from '../src/lib/fiscal-year.js';

test('Nepal fiscal-year label maps Gregorian start year to Bikram Sambat', () => {
  assert.equal(getFiscalYearLabel(2026, 'NPR'), '2083/84');
  assert.equal(getFiscalYearLabel(2025, 'NPR'), '2082/83');
});

test('non-NPR fiscal-year labels remain Gregorian', () => {
  assert.equal(getFiscalYearLabel(2026, 'USD'), '2026/27');
});

test('invalid fiscal-year start years are rejected', () => {
  assert.throws(() => getFiscalYearLabel(20), RangeError);
});
