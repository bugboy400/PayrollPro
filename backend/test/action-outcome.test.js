import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyActionOutcome } from '../src/lib/action-outcome.js';

test('classifies successful mutation responses', () => {
  for (const status of [200, 201, 204, 302]) assert.equal(classifyActionOutcome(status), 'SUCCESS');
});

test('distinguishes denied and rejected attempts', () => {
  assert.equal(classifyActionOutcome(401), 'DENIED');
  assert.equal(classifyActionOutcome(403), 'DENIED');
  for (const status of [400, 404, 409, 422, 429]) assert.equal(classifyActionOutcome(status), 'REJECTED');
});

test('classifies server errors and invalid status values as failed', () => {
  assert.equal(classifyActionOutcome(500), 'FAILED');
  assert.equal(classifyActionOutcome(503), 'FAILED');
  assert.equal(classifyActionOutcome(NaN), 'FAILED');
});
