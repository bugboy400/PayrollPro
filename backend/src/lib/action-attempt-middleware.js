import { classifyActionOutcome } from './action-outcome.js';

const MUTATIONS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function createActionAttemptMiddleware({ prisma, clientIp = () => null, logger = console }) {
  return async function actionAttemptMiddleware(req, res, next) {
    if (!req.path.startsWith('/api/') || !MUTATIONS.has(req.method)) return next();

    const requestId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const parts = req.path.split('/').filter(Boolean);
    const entity = String(parts[1] || 'API').toUpperCase().slice(0, 120);
    const entityId = parts.find((part) => /^\d+$/.test(part)) || null;
    res.setHeader('X-Request-ID', requestId);

    let attempt;
    try {
      attempt = await prisma.actionAttempt.create({
        data: {
          requestId,
          userId: null,
          method: req.method,
          path: req.path.slice(0, 500),
          entity,
          entityId,
          action: `${req.method} ${req.path}`.slice(0, 600),
          outcome: 'PENDING',
          responseStatus: 0,
          ipAddress: clientIp(req),
          userAgent: String(req.headers['user-agent'] || '').slice(0, 500) || null,
        },
        select: { id: true },
      });
    } catch (error) {
      logger.error?.('Action-attempt audit could not be persisted; blocking mutation:', error.message);
      return res.status(503).json({ error: 'This action cannot be processed because its audit record could not be secured.', requestId });
    }

    let finalized = false;
    const finalize = async (status, outcome) => {
      if (finalized) return;
      finalized = true;
      try {
        await prisma.actionAttempt.update({
          where: { id: attempt.id },
          data: {
            userId: req.user?.id ?? null,
            responseStatus: status,
            outcome,
          },
        });
      } catch (error) {
        logger.error?.(`Action-attempt ${requestId} remains pending because finalization failed:`, error.message);
      }
    };

    res.once('finish', () => { void finalize(res.statusCode, classifyActionOutcome(res.statusCode)); });
    res.once('close', () => {
      if (!res.writableFinished) void finalize(499, 'FAILED');
    });
    next();
  };
}
