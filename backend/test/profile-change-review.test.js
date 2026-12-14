import test from 'node:test';
import assert from 'node:assert/strict';
import { validateProfileChangeReviewer } from '../src/lib/profile-change-review.js';

test('Admin can resolve their own low-risk profile request when an audit reason is supplied', () => {
  assert.deepEqual(validateProfileChangeReviewer({ requesterId: 7, reviewerId: 7, reviewerRole: 'ADMIN', reason: 'Correct my phone number' }), { allowed: true, selfReview: true });
});

test('Admin self-review requires a meaningful reason', () => {
  assert.equal(validateProfileChangeReviewer({ requesterId: 7, reviewerId: 7, reviewerRole: 'ADMIN', reason: 'no' }).code, 'SELF_REVIEW_REASON_REQUIRED');
});

test('Non-admin users cannot self-review their own profile requests', () => {
  assert.equal(validateProfileChangeReviewer({ requesterId: 7, reviewerId: 7, reviewerRole: 'HR', reason: 'Reviewed' }).code, 'SELF_REVIEW_NOT_ALLOWED');
});

test('A different authorized reviewer may review a request without being its requester', () => {
  assert.deepEqual(validateProfileChangeReviewer({ requesterId: 7, reviewerId: 8, reviewerRole: 'HR', reason: '' }), { allowed: true, selfReview: false });
});
