// Phase 2 tests: roles, assignment authorisation, log lifecycle,
// Redis token-bucket rate limiting (fake Redis, no live services).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveRegistrationRole,
  canCoachAccessClient,
  canTransitionLog,
  initialLogStatus,
  isReadOnlyRole,
} from '../authz.js';
import { createRateLimiter, tokenBucketStep } from '../rate-limit.js';

/* ─── Roles ──────────────────────────────────────────────────────── */
test('role cannot be self-assigned via identifier or missing invite code', () => {
  assert.equal(resolveRegistrationRole({}), 'user');
  assert.equal(resolveRegistrationRole({ coachInviteCode: 'coach@x.com' }), 'user');
  assert.equal(
    resolveRegistrationRole({ coachInviteCode: 'wrong', expectedInviteCode: 's3cret' }),
    'user',
  );
  // Even an empty configured code must not match an empty submission.
  assert.equal(
    resolveRegistrationRole({ coachInviteCode: '', expectedInviteCode: '' }),
    'user',
  );
});

test('coach role only with the correct invite code', () => {
  assert.equal(
    resolveRegistrationRole({ coachInviteCode: 's3cret', expectedInviteCode: 's3cret' }),
    'coach',
  );
});

test('guest demo role is read-only', () => {
  assert.equal(isReadOnlyRole('guest'), true);
  assert.equal(isReadOnlyRole('user'), false);
  assert.equal(isReadOnlyRole('coach'), false);
});

/* ─── Assignment authorisation ───────────────────────────────────── */
test('coach accesses only actively assigned clients', () => {
  const active = { coachId: 'c1', clientId: 'u1', status: 'active' };
  assert.equal(canCoachAccessClient(active, 'c1', 'u1'), true);
  assert.equal(canCoachAccessClient(active, 'c1', 'u2'), false, 'different client');
  assert.equal(canCoachAccessClient(active, 'c2', 'u1'), false, 'different coach');
  assert.equal(canCoachAccessClient({ ...active, status: 'invited' }, 'c1', 'u1'), false);
  assert.equal(canCoachAccessClient({ ...active, status: 'ended' }, 'c1', 'u1'), false);
  assert.equal(canCoachAccessClient(null, 'c1', 'u1'), false, 'no assignment');
});

/* ─── Log lifecycle ──────────────────────────────────────────────── */
test('log status transitions: pending can be decided, decided is terminal', () => {
  assert.equal(canTransitionLog('pending', 'verified'), true);
  assert.equal(canTransitionLog('pending', 'rejected'), true);
  assert.equal(canTransitionLog('verified', 'rejected'), false);
  assert.equal(canTransitionLog('rejected', 'verified'), false);
  assert.equal(canTransitionLog('pending', 'pending'), false);
});

test('initial log status: user pending, coach verified', () => {
  assert.equal(initialLogStatus('user'), 'pending');
  assert.equal(initialLogStatus('coach'), 'verified');
});

/* ─── Rate limiting ──────────────────────────────────────────────── */
// Fake Redis whose eval() applies the same maths as the Lua script via
// tokenBucketStep, storing bucket state per key.
function fakeRedis() {
  const buckets = new Map();
  return {
    async eval(_script, _numKeys, key, capacity, refillPerMs, nowMs, cost) {
      const result = tokenBucketStep(buckets.get(key), nowMs, { capacity, refillPerMs, cost });
      buckets.set(key, result.state);
      return [result.allowed ? 1 : 0, result.remaining, result.retryAfterMs];
    },
  };
}

function mockReqRes(req = {}) {
  const res = {
    headers: {},
    statusCode: 200,
    body: null,
    set(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  return { req: { ip: '1.2.3.4', ...req }, res };
}

test('rate limiter allows up to capacity, then 429 with Retry-After', async () => {
  let now = 1_000_000;
  const limiter = createRateLimiter({
    redis: fakeRedis(), capacity: 3, windowMs: 60_000, now: () => now,
  });
  for (let i = 0; i < 3; i += 1) {
    const { req, res } = mockReqRes();
    let nextCalled = false;
    await limiter(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true, `request ${i + 1} should pass`);
    assert.equal(res.headers['X-RateLimit-Limit'], '3');
  }
  const { req, res } = mockReqRes();
  let nextCalled = false;
  await limiter(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 429);
  assert.ok(Number(res.headers['Retry-After']) >= 1);
  assert.equal(res.headers['X-RateLimit-Remaining'], '0');
});

test('rate limiter refills over time', async () => {
  let now = 1_000_000;
  const limiter = createRateLimiter({
    redis: fakeRedis(), capacity: 2, windowMs: 10_000, now: () => now,
  });
  const hit = async () => {
    const { req, res } = mockReqRes();
    let passed = false;
    await limiter(req, res, () => { passed = true; });
    return passed;
  };
  assert.equal(await hit(), true);
  assert.equal(await hit(), true);
  assert.equal(await hit(), false, 'bucket empty');
  now += 5_000; // half the window -> 1 token back
  assert.equal(await hit(), true, 'one token refilled');
  assert.equal(await hit(), false);
  now += 10_000; // full window -> bucket capped at capacity
  assert.equal(await hit(), true);
  assert.equal(await hit(), true);
  assert.equal(await hit(), false, 'refill never exceeds capacity');
});

test('rate limiter keys buckets per user', async () => {
  const limiter = createRateLimiter({
    redis: fakeRedis(), capacity: 1, windowMs: 60_000, now: () => 1_000_000,
  });
  const hit = async (userId) => {
    const { req, res } = mockReqRes({ user: { userId } });
    let passed = false;
    await limiter(req, res, () => { passed = true; });
    return passed;
  };
  assert.equal(await hit('u1'), true);
  assert.equal(await hit('u1'), false);
  assert.equal(await hit('u2'), true, 'different user has own bucket');
});

test('rate limiter fail-open vs fail-closed on Redis error', async () => {
  const brokenRedis = { async eval() { throw new Error('redis down'); } };
  const quiet = { warn() {}, error() {} };

  const open = createRateLimiter({
    redis: brokenRedis, capacity: 1, windowMs: 1000, failOpen: true, logger: quiet,
  });
  let passed = false;
  const a = mockReqRes();
  await open(a.req, a.res, () => { passed = true; });
  assert.equal(passed, true, 'general API fails open');

  const closed = createRateLimiter({
    redis: brokenRedis, capacity: 1, windowMs: 1000, failOpen: false, logger: quiet,
  });
  passed = false;
  const b = mockReqRes();
  await closed(b.req, b.res, () => { passed = true; });
  assert.equal(passed, false, 'auth fails closed');
  assert.equal(b.res.statusCode, 503);
});
