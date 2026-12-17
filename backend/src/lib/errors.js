import { logger } from './logger.js';

const VALIDATION_PATTERNS = [
  /\b(required|invalid|must be|must have|provide a valid|enter a valid|minimum \d+ characters|at least \d+ characters|exceed(?:s)?|cannot be negative|not effective|not eligible|does not match|overlap|incomplete|missing|already exists|already been|cannot .* because|cannot be .*|must .* before)\b/i,
  /\b(no active|no verified|no applicable|not found|does not exist|not pending|not available|not supported|not configured|not approved|not verified)\b/i,
];

export function classifyApiError(error) {
  const status = Number(error?.statusCode || error?.status);
  if ([400, 401, 403, 404, 409, 422].includes(status)) return { status, message: error.message || 'The request could not be completed.' };
  if (error?.name === 'ValidationError' || error?.name === 'ZodError') return { status: 400, message: error.message || 'Please check the submitted information.' };
  const code = error?.code;
  if (code === 'P2002') return { status: 409, message: 'A record with these details already exists.' };
  if (code === 'P2025') return { status: 404, message: 'The requested record could not be found.' };
  if (code === 'P2003') return { status: 409, message: 'This record is linked to other records and cannot be changed this way.' };
  if (code === 'P2023' || code === 'P2000' || code === 'P2011' || code === 'P2012') return { status: 400, message: 'The submitted information is incomplete or invalid.' };
  const message = String(error?.message || '');
  if (/\b(forbidden|not authorized|permission denied|only .* can)\b/i.test(message)) return { status: 403, message };
  if (/\b(not found|does not exist)\b/i.test(message)) return { status: 404, message };
  if (/\b(already|conflict|overlap|locked|has been changed|no longer pending)\b/i.test(message)) return { status: 409, message };
  if (VALIDATION_PATTERNS.some((pattern) => pattern.test(message))) return { status: 400, message };
  return { status: 500, message: 'An unexpected server error occurred. Please try again or contact an administrator.' };
}

export function handleRouteError(res, error, fallback = 'The request could not be completed.', req = null) {
  const classified = classifyApiError(error);
  logger.error('API route failed', {
    requestId: req?.id || null,
    method: req?.method || null,
    path: req?.originalUrl || req?.path || null,
    status: classified.status,
    error,
  });
  if (res.headersSent) return;
  const message = classified.status === 500 ? classified.message : (classified.message || fallback);
  return res.status(classified.status).json({ error: message, ...(req?.id ? { requestId: req.id } : {}) });
}
