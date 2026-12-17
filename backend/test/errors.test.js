import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyApiError } from '../src/lib/errors.js';

test('classifies validation and business-rule errors as client errors', () => {
  assert.equal(classifyApiError(new Error('Enter a valid date')).status, 400);
  assert.equal(classifyApiError(new Error('Payroll period is locked and cannot be recalculated')).status, 409);
  assert.equal(classifyApiError(Object.assign(new Error('Denied'), { status: 403 })).status, 403);
});

test('maps common Prisma errors without exposing database details', () => {
  assert.equal(classifyApiError(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })).status, 409);
  assert.equal(classifyApiError(Object.assign(new Error('Record not found'), { code: 'P2025' })).status, 404);
  assert.match(classifyApiError(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })).message, /already exists/i);
});

test('unexpected errors return a generic client-safe message', () => {
  const result = classifyApiError(new Error('secret database password failed at /srv/private/file.js'));
  assert.equal(result.status, 500);
  assert.doesNotMatch(result.message, /password|private|srv/);
});
