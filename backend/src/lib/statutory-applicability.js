export function resolveStatutoryApplicability({ employeeId, enabledSchemes = [], enrollments = [] }) {
  const selected = new Map();
  for (const enrollment of enrollments) {
    if (!selected.has(enrollment.scheme)) selected.set(enrollment.scheme, enrollment);
  }
  const applicable = [...selected.values()].filter((row) => row.status === 'APPLICABLE');
  if (applicable.length > 1) {
    throw new Error(`Employee ${employeeId} has multiple applicable statutory schemes. Only one of SSF or EPF may apply for the same period.`);
  }
  const missing = applicable.length
    ? []
    : enabledSchemes.filter((scheme) => !selected.has(scheme));
  if (missing.length) {
    throw new Error(`Employee ${employeeId} has incomplete statutory applicability. Configure and independently verify the applicable scheme, or record a verified outcome for each enabled scheme when no scheme applies.`);
  }
  for (const enrollment of selected.values()) {
    if (enrollment.status === 'PENDING' || (enrollment.reviewStatus && enrollment.reviewStatus !== 'VERIFIED')) {
      const reviewState = enrollment.reviewStatus || 'NOT VERIFIED';
      throw new Error(`Employee ${employeeId} has a ${enrollment.scheme} statutory assignment that is not independently verified (${reviewState}). Complete review before processing payroll.`);
    }
  }
  return { selected, applicable };
}
