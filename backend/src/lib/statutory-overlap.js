const MAX_DATE = new Date("9999-12-31T00:00:00.000Z");

/**
 * Build the shared overlap predicate for employee statutory assignments.
 * Only pending-review or verified records block another assignment. Returned
 * and rejected records remain in history but do not prevent a fresh application.
 */
export function buildStatutoryOverlapWhere({ employeeId, scheme, effectiveFrom, effectiveTo = null, excludeId = null }) {
  if (!Number.isInteger(Number(employeeId)) || Number(employeeId) <= 0) {
    throw new Error("A valid employee ID is required for statutory overlap checks.");
  }
  if (!scheme || !effectiveFrom) throw new Error("Scheme and effective start date are required for statutory overlap checks.");
  return {
    employeeId: Number(employeeId),
    scheme,
    ...(excludeId == null ? {} : { id: { not: Number(excludeId) } }),
    status: { in: ["PENDING", "APPLICABLE"] },
    reviewStatus: { in: ["PENDING_REVIEW", "VERIFIED"] },
    effectiveFrom: { lt: effectiveTo || MAX_DATE },
    OR: [{ effectiveTo: null }, { effectiveTo: { gt: effectiveFrom } }],
  };
}
