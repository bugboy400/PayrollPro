import test from 'node:test';
import assert from 'node:assert/strict';
import { isMakerCheckerConflict } from '../src/lib/maker-checker.js';

test('creator cannot review their own rule', () => {
  assert.equal(isMakerCheckerConflict(12, [12, null]), true);
});

test('last editor cannot review a rule created by another user', () => {
  assert.equal(isMakerCheckerConflict(18, [12, 18]), true);
});

test('a different authorized user can review the rule', () => {
  assert.equal(isMakerCheckerConflict(24, [12, 18]), false);
});

test('missing legacy attribution does not create a false identity match', () => {
  assert.equal(isMakerCheckerConflict(24, [null, undefined]), false);
});
