import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createActionAttemptMiddleware } from '../src/lib/action-attempt-middleware.js';

function response() {
  const res = new EventEmitter();
  res.headers = {};
  res.statusCode = 200;
  res.writableFinished = false;
  res.setHeader = (key, value) => { res.headers[key] = value; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

 test('persists pending attempt before allowing mutation route', async () => {
  const events = [];
  const prisma = { actionAttempt: { create: async ({ data }) => { events.push(['create', data]); return { id: 7 }; }, update: async ({ data }) => events.push(['update', data]) } };
  const middleware = createActionAttemptMiddleware({ prisma, clientIp: () => '127.0.0.1' });
  const req = { path: '/api/payroll/42/approve', method: 'POST', headers: {} };
  const res = response();
  let nextCalled = false;
  await middleware(req, res, () => { nextCalled = true; events.push(['next']); });
  assert.equal(events[0][0], 'create');
  assert.equal(events[0][1].outcome, 'PENDING');
  assert.equal(nextCalled, true);
  assert.equal(res.headers['X-Request-ID'], events[0][1].requestId);
  req.user = { id: 9 };
  res.statusCode = 200;
  res.writableFinished = true;
  res.emit('finish');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events[2], ['update', { userId: 9, responseStatus: 200, outcome: 'SUCCESS' }]);
});

test('blocks mutation when the pending audit record cannot be created', async () => {
  const prisma = { actionAttempt: { create: async () => { throw new Error('db unavailable'); } } };
  const middleware = createActionAttemptMiddleware({ prisma, logger: { error() {} } });
  const res = response();
  let nextCalled = false;
  await middleware({ path: '/api/salary/1', method: 'PUT', headers: {} }, res, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 503);
});

test('records a disconnected request as failed', async () => {
  const updates = [];
  const prisma = { actionAttempt: { create: async () => ({ id: 1 }), update: async ({ data }) => updates.push(data) } };
  const middleware = createActionAttemptMiddleware({ prisma });
  const res = response();
  await middleware({ path: '/api/payroll', method: 'POST', headers: {} }, res, () => {});
  res.writableFinished = false;
  res.emit('close');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updates[0].responseStatus, 499);
  assert.equal(updates[0].outcome, 'FAILED');
});
