export function nextStatutoryReviewDate(effectiveFrom, cycleMonths = 6) {
  const start = new Date(effectiveFrom);
  const months = Number(cycleMonths);
  if (Number.isNaN(start.getTime()) || !Number.isInteger(months) || months < 1 || months > 24) {
    throw new Error('A valid effective date and review cycle between 1 and 24 months are required.');
  }
  const day = start.getDate();
  const result = new Date(start);
  result.setDate(1);
  result.setMonth(result.getMonth() + months);
  const lastDay = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
  result.setDate(Math.min(day, lastDay));
  return result;
}

export function validateStatutoryChangeWindow({ effectiveFrom, currentAssignment, cycleMonths = 6 }) {
  if (!currentAssignment) return { allowed: true, nextReviewDate: null };
  const nextReviewDate = nextStatutoryReviewDate(currentAssignment.effectiveFrom, cycleMonths);
  const requested = new Date(effectiveFrom);
  if (Number.isNaN(requested.getTime())) throw new Error('Enter a valid future effective date for the planned scheme change.');
  return { allowed: requested >= nextReviewDate, nextReviewDate };
}
