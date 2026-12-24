/**
 * G+PRO Fitness Platform — Core REST Service
 * JWT auth, Nodemailer OTP, Redis cache, Redis Streams write pipeline
 * (consumer-service applies events to MongoDB idempotently; Phase 3).
 */
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';
import Redis from 'ioredis';
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import {
  User,
  CoachClient,
  DailyRoutine,
  ClientMetric,
  ScheduledEvent,
} from './models.js';
import { publishEvent, streamConfigFromEnv } from './streams.js';
import { createRateLimiter } from './rate-limit.js';
import { createMetrics } from './metrics.js';
import {
  safeEqual,
  resolveRegistrationRole,
  canCoachAccessClient,
  canTransitionLog,
  initialLogStatus,
} from './authz.js';

const PORT = parseInt(process.env.PORT || '4000', 10);
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-production';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
const OTP_TTL_SECONDS = 300;

/* ─── Redis Client (TLS-aware) ───────────────────────────────────── */
function createRedisClient(label = 'redis') {
  const url = process.env.REDIS_URL || 'redis://localhost:6379';
  const isTls = url.startsWith('rediss://');

  const client = new Redis(url, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
    ...(isTls && { tls: {} }),
  });

  client.on('error', (err) => console.error(`[${label}] Redis error:`, err.message));
  client.on('connect', () => console.log(`[${label}] Redis connected`));
  return client;
}

const metrics = createMetrics('core');
const redis = createRedisClient('core-redis');
const redisPub = createRedisClient('core-pub');

/* ─── Rate Limiters (Phase 2, Redis token bucket) ──────────────────
 * Auth/OTP: strict, fail-closed, keyed by IP + identifier so one target
 * account cannot be OTP-bombed from rotating IPs as easily.
 * General API: moderate burst, fail-open, keyed by user id once the
 * authenticate middleware has run, else IP. */
const envInt = (name, fallback) => {
  const v = parseInt(process.env[name] || '', 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

const authRateLimit = createRateLimiter({
  redis,
  capacity: envInt('RATE_LIMIT_AUTH_CAPACITY', 5),
  windowMs: envInt('RATE_LIMIT_AUTH_WINDOW_MS', 5 * 60 * 1000),
  keyPrefix: 'rl:auth',
  failOpen: false,
  keyGenerator: (req) => `ip:${req.ip || 'unknown'}:${String(req.body?.identifier || '').toLowerCase()}`,
  onRejected: () => metrics.rateLimitRejected('auth'),
});

const apiRateLimit = createRateLimiter({
  redis,
  capacity: envInt('RATE_LIMIT_API_CAPACITY', 120),
  windowMs: envInt('RATE_LIMIT_API_WINDOW_MS', 60 * 1000),
  keyPrefix: 'rl:api',
  failOpen: true,
  onRejected: () => metrics.rateLimitRejected('api'),
});

/* ─── MongoDB ────────────────────────────────────────────────────── */
await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/gpluspro_fitness');
console.log('[core] MongoDB connected');

/* ─── Nodemailer (Gmail SMTP with TLS) ────────────────────────────── */
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: parseInt(process.env.SMTP_PORT || '465', 10),
  secure: true,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

/* ─── Streams Write Pipeline (Phase 3) ─────────────────────────────
 * Writes are published to Redis Streams and applied to MongoDB by
 * consumer-service (at-least-once + eventId idempotency). If Redis is
 * unavailable we return 503 rather than silently buffering in memory —
 * the old buffer lost writes on crash while claiming success. */
const streamCfg = streamConfigFromEnv();

async function publishWrite(req, res, type, payload) {
  try {
    const event = await publishEvent(redis, {
      stream: streamCfg.stream,
      type,
      payload,
      idempotencyKey: req.headers['idempotency-key'],
    });
    metrics.streamEvent('publish', type);
    return event;
  } catch (err) {
    console.error(`[streams] publish failed type=${type}:`, err.message);
    res.status(503).json({ error: 'Write pipeline unavailable, please retry' });
    return null;
  }
}

/* ─── Express App ──────────────────────────────────────────────────── */
const app = express();
// Behind Railway/Vercel proxies req.ip must come from X-Forwarded-For,
// otherwise every rate-limit bucket collapses into the proxy's IP.
app.set('trust proxy', 1);

const corsOptions = {
  origin: (origin, callback) => {
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
    const allowed = [
      frontendUrl,
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null,
      process.env.CORS_ALLOWED_ORIGINS?.split(',').filter(Boolean) || [],
    ].flat().filter(Boolean);
    
    if (!origin || allowed.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error(`CORS blocked: ${origin}`));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
};

app.use(cors(corsOptions));
app.use(express.json({ limit: '1mb' }));
app.use(metrics.httpMiddleware);
// Internal Prometheus scrape only — do not expose publicly in production.
app.get('/metrics', metrics.metricsHandler());

/* ─── Health Check ───────────────────────────────────────────────── */
app.get('/health', async (_req, res) => {
  const health = {
    service: 'core-service',
    status: 'ok',
    timestamp: new Date().toISOString(),
    mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    redis: redis.status === 'ready' ? 'connected' : redis.status,
    stream: streamCfg.stream,
  };
  res.status(health.mongodb === 'connected' ? 200 : 503).json(health);
});

/* ─── Auth Middleware ────────────────────────────────────────────── */
function authenticate(req, res, next) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing authorization token' });
  }
  try {
    const token = header.slice(7);
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }
    next();
  };
}

/* ─── OTP Helpers ────────────────────────────────────────────────── */
function generateOTP() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function isPhone(value) {
  return /^\+?[\d\s-]{10,15}$/.test(value.replace(/\s/g, ''));
}

async function sendOTPEmail(email, otp) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.warn('[otp] SMTP not configured — OTP logged to console:', otp);
    console.log(`[otp] To: ${email} | Code: ${otp}`);
    return;
  }
  try {
    await transporter.sendMail({
      from: `"G+PRO Fitness Platform" <${process.env.SMTP_USER}>`,
      to: email,
      subject: 'Your G+PRO Verification Code',
      html: `
        <div style="background:#0a0a0f;color:#fff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;padding:40px;text-align:center;border:1px solid rgba(0,229,255,0.1);border-radius:16px;">
          <div style="margin-bottom:32px;">
            <div style="display:inline-block;background:linear-gradient(135deg,#00e5ff 0%,#00d9e9 100%);padding:2px;border-radius:12px;margin-bottom:16px;">
              <div style="background:#0a0a0f;padding:12px 24px;border-radius:10px;">
                <span style="color:#00e5ff;font-weight:700;font-size:20px;letter-spacing:2px;">G+PRO</span>
              </div>
            </div>
            <p style="color:#888;margin:0;font-size:13px;letter-spacing:1px;text-transform:uppercase;">FITNESS PLATFORM</p>
          </div>
          <p style="color:#ccc;margin:0 0 24px;font-size:14px;">Your Verification Code</p>
          <div style="font-size:48px;letter-spacing:8px;font-weight:700;color:#00e5ff;background:rgba(0,229,255,0.08);padding:24px;border:1px solid rgba(0,229,255,0.2);border-radius:12px;display:inline-block;margin:24px 0;font-family:'Courier New',monospace;">
            ${otp}
          </div>
          <div style="background:rgba(0,229,255,0.05);padding:16px;border-radius:8px;margin:24px 0;">
            <p style="color:#666;margin:0;font-size:12px;">Valid for 5 minutes. Do not share this code with anyone.</p>
          </div>
          <p style="color:#444;margin:16px 0 0;font-size:11px;line-height:1.6;">If you didn't request this code, you can safely ignore this email.</p>
        </div>
      `,
    });
    console.log(`[otp] Email sent successfully to ${email}`);
  } catch (err) {
    console.error(`[otp] Email send failed for ${email}:`, err.message);
    console.log(`[otp] Fallback — OTP logged to console: ${otp}`);
  }
}

/* ─── Auth Routes ────────────────────────────────────────────────── */
app.post('/api/auth/send-otp', authRateLimit, async (req, res) => {
  try {
    const { identifier } = req.body;
    if (!identifier || (!isEmail(identifier) && !isPhone(identifier))) {
      return res.status(400).json({ error: 'Valid email or phone number required' });
    }

    const otp = generateOTP();
    const sessionId = uuidv4();
    const cacheKey = `otp:${sessionId}`;

    await redis.setex(
      cacheKey,
      OTP_TTL_SECONDS,
      JSON.stringify({ otp, identifier, attempts: 0 })
    );

    if (isEmail(identifier)) {
      await sendOTPEmail(identifier, otp);
    } else {
      console.log(`[otp] Phone OTP for ${identifier}: ${otp}`);
    }

    res.json({ sessionId, expiresIn: OTP_TTL_SECONDS, message: 'OTP sent successfully' });
  } catch (err) {
    console.error('[send-otp]', err);
    res.status(500).json({ error: 'Failed to send OTP' });
  }
});

app.post('/api/auth/verify-otp', authRateLimit, async (req, res) => {
  try {
    const { sessionId, otp, identifier, coachInviteCode } = req.body;
    if (!sessionId || !otp) {
      return res.status(400).json({ error: 'Session ID and OTP required' });
    }

    const cacheKey = `otp:${sessionId}`;
    const raw = await redis.get(cacheKey);
    if (!raw) {
      return res.status(400).json({ error: 'OTP expired or invalid session' });
    }

    const session = JSON.parse(raw);
    if (session.attempts >= 5) {
      await redis.del(cacheKey);
      return res.status(429).json({ error: 'Too many attempts. Request a new OTP.' });
    }

    if (session.otp !== otp.trim()) {
      session.attempts += 1;
      await redis.setex(cacheKey, OTP_TTL_SECONDS, JSON.stringify(session));
      return res.status(401).json({ error: 'Incorrect OTP', attemptsRemaining: 5 - session.attempts });
    }

    await redis.del(cacheKey);

    const resolvedIdentifier = identifier || session.identifier;
    const isEmailId = isEmail(resolvedIdentifier);

    let user = await User.findOne(
      isEmailId ? { email: resolvedIdentifier.toLowerCase() } : { phone: resolvedIdentifier }
    );

    if (!user) {
      user = await User.create({
        email: isEmailId ? resolvedIdentifier.toLowerCase() : `${resolvedIdentifier.replace(/\D/g, '')}@gpluspro.local`,
        phone: isEmailId ? undefined : resolvedIdentifier,
        displayName: isEmailId ? resolvedIdentifier.split('@')[0] : resolvedIdentifier,
        // Role never derives from the identifier; coach needs the server invite code.
        role: resolveRegistrationRole({ coachInviteCode, expectedInviteCode: process.env.COACH_INVITE_CODE }),
      });
    }

    user.lastLoginAt = new Date();
    await user.save();

    const token = jwt.sign(
      { userId: user._id, email: user.email, role: user.role, scopes: user.role === 'coach' ? ['coach:admin', 'user:read'] : ['user:read', 'user:write'] },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    await redis.setex(`session:${user._id}`, 7 * 24 * 3600, token);

    res.json({
      token,
      user: {
        id: user._id,
        email: user.email,
        phone: user.phone,
        role: user.role,
        displayName: user.displayName,
        macroTargets: user.macroTargets,
        macroConsumed: user.macroConsumed,
      },
    });
  } catch (err) {
    console.error('[verify-otp]', err);
    res.status(500).json({ error: 'Verification failed' });
  }
});

/* ─── User Dashboard Routes ────────────────────────────────────────── */
app.get('/api/user/profile', authenticate, apiRateLimit, async (req, res) => {
  const user = await User.findById(req.user.userId).select('-__v');
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json(user);
});

app.get('/api/user/routine/:date', authenticate, apiRateLimit, async (req, res) => {
  const { date } = req.params;
  const cacheKey = `routine:${req.user.userId}:${date}`;
  const cached = await redis.get(cacheKey);

  if (cached) { metrics.cacheHit('routine'); return res.json(JSON.parse(cached)); }
  metrics.cacheMiss('routine');

  let routine = await DailyRoutine.findOne({ userId: req.user.userId, date });
  if (!routine) {
    routine = {
      userId: req.user.userId,
      date,
      items: getDefaultChecklistItems(),
      progressPercent: 0,
    };
  }

  await redis.setex(cacheKey, 3600, JSON.stringify(routine));
  res.json(routine);
});

app.patch('/api/user/routine/:date', authenticate, apiRateLimit, requireRole('user', 'coach'), async (req, res) => {
  const { date } = req.params;
  const { items, progressPercent } = req.body;
  const cacheKey = `routine:${req.user.userId}:${date}`;

  const payload = {
    userId: req.user.userId,
    date,
    items,
    progressPercent,
  };

  const event = await publishWrite(req, res, 'routine.updated', payload);
  if (!event) return;
  await redis.setex(cacheKey, 3600, JSON.stringify(payload));
  res.status(202).json({ success: true, cached: true, queued: true, eventId: event.eventId });
});

app.patch('/api/user/macros', authenticate, apiRateLimit, async (req, res) => {
  const { macroConsumed } = req.body;
  const cacheKey = `macros:${req.user.userId}`;

  const event = await publishWrite(req, res, 'macros.updated', { userId: req.user.userId, macroConsumed });
  if (!event) return;
  await redis.setex(cacheKey, 3600, JSON.stringify(macroConsumed));
  res.status(202).json({ success: true, queued: true, eventId: event.eventId, macroConsumed });
});

app.get('/api/user/events', authenticate, apiRateLimit, async (req, res) => {
  const cacheKey = `events:${req.user.userId}`;
  const cached = await redis.get(cacheKey);
  if (cached) { metrics.cacheHit('events'); return res.json(JSON.parse(cached)); }
  metrics.cacheMiss('events');

  const events = await ScheduledEvent.find({ userId: req.user.userId, enabled: true });
  const defaultEvents = getDefaultScheduledEvents(req.user.userId);
  const merged = events.length ? events : defaultEvents;

  await redis.setex(cacheKey, 3600, JSON.stringify(merged));
  res.json(merged);
});

/* ─── Coach Assignment + Verified Logs (Phase 2) ───────────────────
 * Every coach action on a client requires an ACTIVE CoachClient
 * assignment; role alone is never enough. This closes the old hole
 * where any coach could list/log/notify every user in the system. */

async function findActiveAssignment(coachId, clientId) {
  if (!mongoose.isValidObjectId(clientId)) return null;
  return CoachClient.findOne({ coachId, clientId, status: 'active' });
}

/** 403 unless this coach has an active assignment with :clientId/body client. */
async function requireAssignedClient(req, res, next) {
  const clientId = req.params.clientId || req.body?.clientId;
  if (!clientId) return res.status(400).json({ error: 'clientId required' });
  const assignment = await findActiveAssignment(req.user.userId, clientId);
  if (!canCoachAccessClient(assignment, req.user.userId, clientId)) {
    return res.status(403).json({ error: 'Client is not assigned to this coach' });
  }
  req.assignment = assignment;
  return next();
}

// Coach invites a client by email/phone. Client must already be registered.
app.post('/api/coach/invite', authenticate, apiRateLimit, requireRole('coach'), async (req, res) => {
  const { identifier } = req.body || {};
  if (!identifier) return res.status(400).json({ error: 'Client email or phone required' });
  const client = await User.findOne(
    isEmail(identifier) ? { email: identifier.toLowerCase() } : { phone: identifier },
  );
  if (!client) return res.status(404).json({ error: 'Client not found; ask them to register first' });
  if (String(client._id) === String(req.user.userId)) {
    return res.status(400).json({ error: 'A coach cannot invite themselves' });
  }
  const existing = await CoachClient.findOne({ coachId: req.user.userId, clientId: client._id });
  if (existing?.status === 'active') return res.status(409).json({ error: 'Client already assigned' });
  if (existing?.status === 'invited') return res.status(409).json({ error: 'Invite already pending' });
  // Re-invite after an ended assignment reuses the unique pair document.
  const assignment = existing
    ? await CoachClient.findByIdAndUpdate(existing._id,
        { $set: { status: 'invited', invitedAt: new Date(), respondedAt: null, endedAt: null } },
        { new: true })
    : await CoachClient.create({ coachId: req.user.userId, clientId: client._id, status: 'invited' });
  await redisPub.publish('gpluspro:alarms', JSON.stringify({
    userId: client._id, eventType: 'custom',
    label: 'A coach invited you to connect on G+PRO',
    timestamp: new Date().toISOString(), source: 'coach-invite',
  }));
  return res.status(201).json({ success: true, assignment });
});

// Client lists invites addressed to them.
app.get('/api/user/coach-invites', authenticate, apiRateLimit, async (req, res) => {
  const invites = await CoachClient.find({ clientId: req.user.userId, status: 'invited' })
    .populate('coachId', 'displayName email');
  res.json(invites);
});

// Client accepts/declines an invite. Only the invited client may respond.
app.post('/api/user/coach-invites/:assignmentId/respond', authenticate, apiRateLimit, async (req, res) => {
  const { accept } = req.body || {};
  if (typeof accept !== 'boolean') return res.status(400).json({ error: 'accept (boolean) required' });
  const assignment = await CoachClient.findOne({
    _id: req.params.assignmentId, clientId: req.user.userId, status: 'invited',
  });
  if (!assignment) return res.status(404).json({ error: 'Pending invite not found' });
  assignment.status = accept ? 'active' : 'ended';
  assignment.respondedAt = new Date();
  if (!accept) assignment.endedAt = new Date();
  await assignment.save();
  return res.json({ success: true, assignment });
});

// Client sees their active coach (or null).
app.get('/api/user/coach', authenticate, apiRateLimit, async (req, res) => {
  const assignment = await CoachClient.findOne({ clientId: req.user.userId, status: 'active' })
    .populate('coachId', 'displayName email');
  res.json(assignment ? { coach: assignment.coachId, assignmentId: assignment._id } : { coach: null });
});

// Coach lists ONLY assigned active clients (same response shape as before).
app.get('/api/coach/clients', authenticate, apiRateLimit, requireRole('coach'), async (req, res) => {
  const assignments = await CoachClient.find({ coachId: req.user.userId, status: 'active' })
    .select('clientId');
  const clients = await User.find({ _id: { $in: assignments.map((a) => a.clientId) } })
    .select('displayName email macroTargets macroConsumed updatedAt');
  res.json(clients);
});

// Coach ends an assignment.
app.post('/api/coach/clients/:clientId/end', authenticate, apiRateLimit, requireRole('coach'), requireAssignedClient, async (req, res) => {
  req.assignment.status = 'ended';
  req.assignment.endedAt = new Date();
  await req.assignment.save();
  res.json({ success: true });
});

/* Metric logs: coach-entered (assigned client) start verified;
 * user-submitted start pending and enter charts only after review. */
app.post('/api/coach/metrics', authenticate, apiRateLimit, requireRole('coach'), requireAssignedClient, async (req, res) => {
  const { clientId, metricType, value, notes } = req.body;
  const payload = {
    coachId: req.user.userId,
    clientId,
    metricType,
    value,
    notes,
    status: initialLogStatus('coach'),
    submittedBy: req.user.userId,
    verifiedBy: req.user.userId,
    verifiedAt: new Date().toISOString(),
    loggedAt: new Date().toISOString(),
  };
  const event = await publishWrite(req, res, 'metric.created', payload);
  if (!event) return;

  await redisPub.publish('gpluspro:coach:notification', JSON.stringify({
    type: 'metric_logged',
    coachId: req.user.userId,
    clientId,
    metricType,
    message: `Coach logged ${metricType} for client`,
    timestamp: new Date().toISOString(),
  }));

  // 202 + queued/eventId: persisted asynchronously by the consumer;
  // metric echoes the accepted payload for frontend compatibility.
  res.status(202).json({ success: true, queued: true, eventId: event.eventId, metric: { ...payload, eventId: event.eventId } });
});

// User submits their own log; it stays pending until coach review.
app.post('/api/user/metrics', authenticate, apiRateLimit, async (req, res) => {
  const { metricType, value, notes } = req.body || {};
  if (!metricType) return res.status(400).json({ error: 'metricType required' });
  const assignment = await CoachClient.findOne({ clientId: req.user.userId, status: 'active' });
  const payload = {
    coachId: assignment?.coachId,
    clientId: req.user.userId,
    metricType,
    value,
    notes,
    status: initialLogStatus(req.user.role),
    submittedBy: req.user.userId,
    loggedAt: new Date().toISOString(),
  };
  const event = await publishWrite(req, res, 'metric.created', payload);
  if (!event) return;
  return res.status(202).json({ success: true, queued: true, eventId: event.eventId, metric: { ...payload, eventId: event.eventId } });
});

// Chart data: verified logs only by default. The owner may pass
// ?includePending=true to preview their own unreviewed entries.
// Legacy rows with no status count as verified (pre-Phase-2 history).
app.get('/api/user/metrics', authenticate, apiRateLimit, async (req, res) => {
  const includePending = req.query.includePending === 'true';
  const statusFilter = includePending
    ? { status: { $in: ['verified', 'pending'] } }
    : { $or: [{ status: 'verified' }, { status: { $exists: false } }] };
  const metrics = await ClientMetric.find({ clientId: req.user.userId, ...statusFilter })
    .sort({ loggedAt: -1 })
    .limit(200);
  res.json(metrics);
});

// Coach review queue: pending logs from assigned active clients only.
app.get('/api/coach/review-queue', authenticate, apiRateLimit, requireRole('coach'), async (req, res) => {
  const assignments = await CoachClient.find({ coachId: req.user.userId, status: 'active' })
    .select('clientId');
  const pending = await ClientMetric.find({
    clientId: { $in: assignments.map((a) => a.clientId) },
    status: 'pending',
  }).sort({ loggedAt: 1 }).limit(200);
  res.json(pending);
});

// Verify/reject one pending log; assignment to that client is required.
async function decideMetric(req, res, decision) {
  const metric = await ClientMetric.findById(req.params.metricId);
  if (!metric) return res.status(404).json({ error: 'Metric log not found' });
  const assignment = await findActiveAssignment(req.user.userId, metric.clientId);
  if (!canCoachAccessClient(assignment, req.user.userId, metric.clientId)) {
    return res.status(403).json({ error: 'Client is not assigned to this coach' });
  }
  if (!canTransitionLog(metric.status, decision)) {
    return res.status(409).json({ error: `Log is already ${metric.status}` });
  }
  metric.status = decision;
  metric.verifiedBy = req.user.userId;
  metric.verifiedAt = new Date();
  if (decision === 'rejected') metric.rejectionReason = String(req.body?.reason || '');
  await metric.save();
  return res.json({ success: true, metric });
}

app.post('/api/coach/metrics/:metricId/verify', authenticate, apiRateLimit, requireRole('coach'),
  (req, res) => decideMetric(req, res, 'verified'));
app.post('/api/coach/metrics/:metricId/reject', authenticate, apiRateLimit, requireRole('coach'),
  (req, res) => decideMetric(req, res, 'rejected'));

app.post('/api/coach/notify', authenticate, apiRateLimit, requireRole('coach'), requireAssignedClient, async (req, res) => {
  const { clientId, message, eventType } = req.body;

  await redisPub.publish('gpluspro:alarms', JSON.stringify({
    userId: clientId,
    eventType: eventType || 'custom',
    label: message,
    timestamp: new Date().toISOString(),
    source: 'coach',
  }));

  res.json({ success: true, broadcast: true });
});

app.patch('/api/coach/client/:clientId/macros', authenticate, apiRateLimit, requireRole('coach'), requireAssignedClient, async (req, res) => {
  const { macroTargets } = req.body;
  await User.findByIdAndUpdate(req.params.clientId, { $set: { macroTargets } });
  await redis.del(`macros:${req.params.clientId}`);
  res.json({ success: true });
});

/* Admin promotion: the only path to coach besides COACH_INVITE_CODE at
 * registration. Disabled entirely unless ADMIN_SECRET is configured.
 * Also used to demote legacy self-assigned coaches (role: 'user'). */
app.post('/api/admin/set-role', async (req, res) => {
  if (!process.env.ADMIN_SECRET) {
    return res.status(503).json({ error: 'Admin endpoint disabled (ADMIN_SECRET not set)' });
  }
  if (!safeEqual(req.headers['x-admin-secret'], process.env.ADMIN_SECRET)) {
    return res.status(403).json({ error: 'Invalid admin secret' });
  }
  const { identifier, role } = req.body || {};
  if (!identifier || !['user', 'coach'].includes(role)) {
    return res.status(400).json({ error: 'identifier and role (user|coach) required' });
  }
  const user = await User.findOneAndUpdate(
    isEmail(identifier) ? { email: identifier.toLowerCase() } : { phone: identifier },
    { $set: { role } },
    { new: true },
  ).select('email role displayName');
  if (!user) return res.status(404).json({ error: 'User not found' });
  return res.json({ success: true, user });
});

/* ─── Default Data Helpers ───────────────────────────────────────── */
function getDefaultChecklistItems() {
  return [
    { id: 'w1', label: 'Strength Training', category: 'workout', subCategory: 'strength', completed: false },
    { id: 'w2', label: 'Cardio Session', category: 'workout', subCategory: 'cardio', completed: false },
    { id: 'w3', label: 'Yoga Flow', category: 'workout', subCategory: 'yoga', completed: false },
    { id: 's1', label: 'Whey Protein', category: 'supplement', subCategory: 'morning', completed: false },
    { id: 's2', label: 'Creatine', category: 'supplement', subCategory: 'pre-workout', completed: false },
    { id: 's3', label: 'Omega-3', category: 'supplement', subCategory: 'evening', completed: false },
    { id: 'm1', label: 'Breakfast', category: 'meal', subCategory: 'breakfast', completed: false },
    { id: 'm2', label: 'Lunch', category: 'meal', subCategory: 'lunch', completed: false },
    { id: 'm3', label: 'Dinner', category: 'meal', subCategory: 'dinner', completed: false },
  ];
}

function getDefaultScheduledEvents(userId) {
  return [
    { userId, eventType: 'gym_time', label: 'Gym Time', scheduledAt: '07:00', enabled: true },
    { userId, eventType: 'supplement', label: 'Supplement Tracker', scheduledAt: '08:00', enabled: true },
    { userId, eventType: 'breakfast', label: 'Breakfast', scheduledAt: '08:30', enabled: true },
    { userId, eventType: 'lunch', label: 'Lunch', scheduledAt: '13:00', enabled: true },
    { userId, eventType: 'dinner', label: 'Dinner', scheduledAt: '20:00', enabled: true },
  ];
}

/* ─── Alarm Scheduler (publishes to Redis Pub/Sub) ───────────────── */
function startAlarmScheduler() {
  const eventSchedule = [
    { eventType: 'gym_time', label: 'Gym Time — Let\'s move!', time: '07:00' },
    { eventType: 'supplement', label: 'Supplement Tracker — Time for your stack', time: '08:00' },
    { eventType: 'breakfast', label: 'Breakfast — Fuel your morning', time: '08:30' },
    { eventType: 'lunch', label: 'Lunch — Midday nutrition check', time: '13:00' },
    { eventType: 'dinner', label: 'Dinner — Evening macro balance', time: '20:00' },
  ];

  setInterval(() => {
    const now = new Date();
    const currentTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    for (const evt of eventSchedule) {
      if (evt.time === currentTime) {
        redisPub.publish('gpluspro:alarms', JSON.stringify({
          eventType: evt.eventType,
          label: evt.label,
          timestamp: now.toISOString(),
          broadcast: true,
        }));
      }
    }
  }, 60000);
}

startAlarmScheduler();

app.listen(PORT, () => {
  console.log(`[core] G+PRO Core Service running on port ${PORT}`);
  console.log(`[core] CORS allowed origin: ${FRONTEND_URL}`);
});
