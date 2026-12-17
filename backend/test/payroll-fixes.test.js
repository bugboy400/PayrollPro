import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateProgressiveTax } from '../src/services/payroll.js';

// Nepal-style table: fixedTax is the tax accumulated at each lower bound.
const cumulative = [
  { lowerBound: 0,       upperBound: 500000,  rate: 1,  fixedTax: 0 },
  { lowerBound: 500000,  upperBound: 700000,  rate: 10, fixedTax: 5000 },
  { lowerBound: 700000,  upperBound: 1000000, rate: 20, fixedTax: 25000 },
  { lowerBound: 1000000, upperBound: null,    rate: 30, fixedTax: 85000 },
];
const marginal = cumulative.map(({ fixedTax, ...b }) => b);

test('tax on a multi-bracket table is not double counted', () => {
  assert.equal(calculateProgressiveTax(400000, cumulative), 4000);
  assert.equal(calculateProgressiveTax(600000, cumulative), 15000);
  assert.equal(calculateProgressiveTax(800000, cumulative), 45000);
  assert.equal(calculateProgressiveTax(1200000, cumulative), 145000);
});

test('fixedTax-bearing tables match marginal tables with the same rates', () => {
  for (const income of [250000, 500000, 650000, 900000, 2000000]) {
    assert.equal(calculateProgressiveTax(income, cumulative), calculateProgressiveTax(income, marginal));
  }
});
