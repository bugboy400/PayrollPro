/** Returns true when the reviewer is also the creator or latest editor. */
export function isMakerCheckerConflict(reviewerId, makerIds = []) {
  if (reviewerId === null || reviewerId === undefined) return false;
  return makerIds.some((makerId) => makerId !== null && makerId !== undefined && Number(makerId) === Number(reviewerId));
}
