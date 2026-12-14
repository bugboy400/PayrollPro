/** Validate profile-change separation of duties, with a reasoned Admin self-service exception. */
export function validateProfileChangeReviewer({ requesterId, reviewerId, reviewerRole, reason = '' }) {
  const selfReview = Number(requesterId) === Number(reviewerId);
  if (!selfReview) return { allowed: true, selfReview: false };
  if (reviewerRole !== 'ADMIN') return { allowed: false, code: 'SELF_REVIEW_NOT_ALLOWED' };
  if (String(reason).trim().length < 5) return { allowed: false, code: 'SELF_REVIEW_REASON_REQUIRED' };
  return { allowed: true, selfReview: true };
}
