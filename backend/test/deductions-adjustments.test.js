import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateAssignedDeductions, adjustmentImpact, applyPayrollDeductionLines } from '../src/lib/deductions.js';

test('fixed and percentage employee deductions calculate on the selected base', () => {
  const rows = calculateAssignedDeductions([
    { id: 1, status: 'ACTIVE', reviewStatus: 'APPROVED', authorizationBasis: 'EMPLOYEE_CONSENT', authorizationReference: 'CONSENT-001', authorizedAt: '2026-01-01', effectiveFrom: '2026-01-01', rule: { id: 7, code: 'LOAN', name: 'Loan', isActive: true, reviewStatus: 'APPROVED', effectiveFrom: '2026-01-01', calculationType: 'FIXED', amount: 1200, baseType: 'BASIC' } },
    { id: 2, status: 'ACTIVE', reviewStatus: 'APPROVED', authorizationBasis: 'LEGAL_ORDER', authorizationReference: 'ORDER-002', authorizedAt: '2026-01-01', effectiveFrom: '2026-01-01', rule: { id: 8, code: 'UNION', name: 'Union', isActive: true, reviewStatus: 'APPROVED', effectiveFrom: '2026-01-01', calculationType: 'PERCENTAGE', rate: 2.5, baseType: 'GROSS' } },
  ], { basic: 30000, gross: 40000, year: 2026, month: 2 });
  assert.deepEqual(rows.map((x) => x.amount), [1200, 1000]);
});

test('inactive, unapproved and out-of-period deductions are excluded', () => {
  const rows = calculateAssignedDeductions([{ id: 1, status: 'ACTIVE', reviewStatus: 'PENDING', effectiveFrom: '2026-01-01', rule: { id: 1, name: 'X', isActive: true, reviewStatus: 'APPROVED', effectiveFrom: '2026-01-01', amount: 10 } }], { year: 2026, month: 1 });
  assert.equal(rows.length, 0);
});

test('one-time deduction is charged only in its effective month', () => {
  const assignment = { id: 1, status: 'ACTIVE', reviewStatus: 'APPROVED', authorizationBasis: 'EMPLOYEE_CONSENT', authorizationReference: 'CONSENT-003', authorizedAt: '2026-02-01', effectiveFrom: '2026-02-10', rule: { id: 1, name: 'Fee', isActive: true, reviewStatus: 'APPROVED', effectiveFrom: '2026-01-01', frequency: 'ONE_TIME', amount: 250 } };
  assert.equal(calculateAssignedDeductions([assignment], { year: 2026, month: 1 }).length, 0);
  assert.equal(calculateAssignedDeductions([assignment], { year: 2026, month: 2 }).length, 1);
});

test('adjustments have explicit signs and reversals exactly offset the approved original', () => {
  const original = { type: 'SUPPLEMENTAL', amount: 500, status: 'APPROVED' };
  assert.equal(adjustmentImpact(original), 500);
  assert.equal(adjustmentImpact({ type: 'RECOVERY', amount: 100 }), 0);
  assert.equal(adjustmentImpact({ type: 'REVERSAL', amount: 500 }, original), -500);
  assert.throws(() => adjustmentImpact({ type: 'REVERSAL', amount: 499 }, original), /exactly match/);
});

test('approved recovery is carried into later payroll as a capped deduction line', () => {
  const calc = { basic: 20000, gross: 22000, net: 1000, otherDeductions: 0 };
  const lines = applyPayrollDeductionLines(calc, [], [{ id: 45, amount: 1500, balance: 1500 }], { year: 2026, month: 3 });
  assert.equal(lines[0].recoveryAdjustmentId, 45);
  assert.equal(lines[0].amount, 1000);
  assert.equal(calc.net, 0);
  assert.equal(calc.otherDeductions, 1000);
});

test('legacy deduction assignments without authorization evidence are excluded', () => {
  const assignment = { id: 9, status: 'ACTIVE', reviewStatus: 'APPROVED', effectiveFrom: '2026-01-01', rule: { id: 9, name: 'Legacy', isActive: true, reviewStatus: 'APPROVED', effectiveFrom: '2026-01-01', amount: 100 } };
  assert.equal(calculateAssignedDeductions([assignment], { year: 2026, month: 2 }).length, 0);
});

test('legacy loan and salary-advance assignments are retained but not applied without Loan Management', () => {
  const assignment = { id: 10, status: 'ACTIVE', reviewStatus: 'APPROVED', authorizationBasis: 'LOAN_AGREEMENT', authorizationReference: 'LOAN-010', authorizedAt: '2026-01-01', recoveryBalance: 5000, recoveredAmount: 4600, effectiveFrom: '2026-01-01', rule: { id: 10, name: 'Legacy loan recovery', isActive: true, reviewStatus: 'APPROVED', effectiveFrom: '2026-01-01', calculationType: 'FIXED', amount: 1000, frequency: 'RECURRING' } };
  assert.equal(calculateAssignedDeductions([assignment], { basic: 30000, gross: 30000, year: 2026, month: 2 }).length, 0);
});
