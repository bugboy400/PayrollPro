export function classifyActionOutcome(statusCode) {
  const status = Number(statusCode);
  if (!Number.isInteger(status) || status < 100 || status > 599) return 'FAILED';
  if (status === 499) return 'FAILED';
  if (status === 401 || status === 403) return 'DENIED';
  if ([400, 404, 409, 422].includes(status) || (status >= 400 && status < 500)) return 'REJECTED';
  if (status >= 500) return 'FAILED';
  return 'SUCCESS';
}
