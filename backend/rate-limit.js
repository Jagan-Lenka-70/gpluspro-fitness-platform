/**
 * Redis-backed token-bucket rate limiter (Phase 2).
 *
 * Why token bucket: it allows short bursts (a dashboard loading several
 * widgets at once) while bounding the sustained rate, unlike a fixed
 * window which allows 2x bursts across a window boundary.
 *
 * Why Lua: refill + consume must be atomic, otherwise concurrent requests
 * across horizontally scaled core instances can over-draw the bucket.
 * The script mirrors tokenBucketStep() below, which exists so the maths
 * is unit-testable without a live Redis.
 *
 * Failure policy is per-limiter: general API fails open (availability over
 * strictness; Redis is also the cache, so its loss already degrades us),
 * auth/OTP fails closed (OTP itself lives in Redis, so nothing works
 * without it anyway, and brute-force protection must not silently vanish).
 */

// KEYS[1]=bucket key, ARGV: capacity, refillPerMs, nowMs, cost
export const TOKEN_BUCKET_LUA = `
local capacity = tonumber(ARGV[1])
local refillPerMs = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])
local data = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil then
  tokens = capacity
  ts = now
end
local elapsed = math.max(0, now - ts)
tokens = math.min(capacity, tokens + elapsed * refillPerMs)
local allowed = 0
local retryAfterMs = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  retryAfterMs = math.ceil((cost - tokens) / refillPerMs)
end
redis.call('HMSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / refillPerMs) + 1000)
return { allowed, math.floor(tokens), retryAfterMs }
`;

/** Pure version of the Lua step, for tests and documentation. */
export function tokenBucketStep(state, nowMs, { capacity, refillPerMs, cost = 1 }) {
  const prev = state || { tokens: capacity, ts: nowMs };
  const elapsed = Math.max(0, nowMs - prev.ts);
  let tokens = Math.min(capacity, prev.tokens + elapsed * refillPerMs);
  let allowed = false;
  let retryAfterMs = 0;
  if (tokens >= cost) {
    tokens -= cost;
    allowed = true;
  } else {
    retryAfterMs = Math.ceil((cost - tokens) / refillPerMs);
  }
  return {
    allowed,
    remaining: Math.floor(tokens),
    retryAfterMs,
    state: { tokens, ts: nowMs },
  };
}

function defaultKey(req) {
  return req.user?.userId ? `u:${req.user.userId}` : `ip:${req.ip || 'unknown'}`;
}

/**
 * createRateLimiter({ redis, capacity, windowMs, keyPrefix, failOpen,
 *                     keyGenerator, now })
 * capacity = burst size; refill rate = capacity per windowMs.
 */
export function createRateLimiter({
  redis,
  capacity,
  windowMs,
  keyPrefix = 'rl',
  failOpen = true,
  keyGenerator = defaultKey,
  onRejected = null, // Phase 4: metrics hook, called on every 429
  now = () => Date.now(),
  logger = console,
}) {
  if (!redis) throw new Error('createRateLimiter requires a redis client');
  const refillPerMs = capacity / windowMs;

  return async function rateLimit(req, res, next) {
    const key = `${keyPrefix}:${keyGenerator(req)}`;
    try {
      const [allowed, remaining, retryAfterMs] = await redis.eval(
        TOKEN_BUCKET_LUA, 1, key, capacity, refillPerMs, now(), 1,
      );
      res.set('X-RateLimit-Limit', String(capacity));
      res.set('X-RateLimit-Remaining', String(Math.max(0, remaining)));
      if (!allowed) {
        const retryAfterSec = Math.max(1, Math.ceil(retryAfterMs / 1000));
        onRejected?.();
        res.set('Retry-After', String(retryAfterSec));
        return res.status(429).json({ error: 'Too many requests', retryAfter: retryAfterSec });
      }
      return next();
    } catch (err) {
      if (failOpen) {
        logger.warn?.(`[rate-limit] Redis error, failing open: ${err.message}`);
        return next();
      }
      logger.error?.(`[rate-limit] Redis error, failing closed: ${err.message}`);
      return res.status(503).json({ error: 'Service temporarily unavailable' });
    }
  };
}
