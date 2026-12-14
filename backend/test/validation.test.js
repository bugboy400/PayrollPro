import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEmail, validateEmail, normalizeNepalPhone, validateNepalPan, parseNonNegativeAmount, parseStrictDate, validateDateRange, validatePercentage, validateEmployeeCode, validateBankAccountNumber, findOversizedText, trimRequestStrings } from '../src/lib/validation.js';

test('email normalization and strict typo detection', () => {
  assert.equal(normalizeEmail('  USER@GMAIL.COM  '), 'user@gmail.com');
  assert.equal(validateEmail('user@gmail.com').valid, true);
  assert.equal(validateEmail('user@gmail.commm').valid, false);
  assert.equal(validateEmail('user gmail.com').valid, false);
});

test('Nepal phone formats normalize consistently', () => {
  assert.equal(normalizeNepalPhone('9841234567'), '+9779841234567');
  assert.equal(normalizeNepalPhone('+977 9841234567'), '+9779841234567');
  assert.equal(normalizeNepalPhone('12345'), null);
  assert.equal(normalizeNepalPhone('9000000000'), null);
});

test('Nepal PAN requires exactly nine digits', () => {
  assert.equal(validateNepalPan('123456789'), true);
  assert.equal(validateNepalPan('12345678'), false);
  assert.equal(validateNepalPan('12345AB89'), false);
  assert.equal(validateEmployeeCode('HR-0002-SR'), true);
  assert.equal(validateEmployeeCode('bad employee id'), false);
  assert.equal(validateBankAccountNumber('001234567890'), true);
  assert.equal(validateBankAccountNumber('123'), false);
});

test('amount, percentage and date ranges reject invalid values', () => {
  assert.equal(parseNonNegativeAmount(-1).valid, false);
  assert.equal(parseNonNegativeAmount('100.25').valid, true);
  assert.equal(parseNonNegativeAmount(0, { allowZero: false }).valid, false);
  assert.equal(validatePercentage(100).valid, true);
  assert.equal(validatePercentage(100.01).valid, false);
  assert.equal(parseStrictDate('2026-02-30').valid, false);
  assert.equal(validateDateRange('2026-05-02', '2026-05-01').valid, false);
});

test('request strings are trimmed without changing numbers', () => {
  assert.deepEqual(trimRequestStrings({ email: ' x@y.com ', nested: [' hi ', 42] }), { email: 'x@y.com', nested: ['hi', 42] });
  assert.equal(findOversizedText({ notes: 'x'.repeat(10001) }), 'body.notes');
});
