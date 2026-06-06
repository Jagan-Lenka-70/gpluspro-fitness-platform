/**
 * G+PRO Fitness Platform — Core REST Service
 * JWT auth, Nodemailer OTP, Redis write-through cache, MongoDB batch flush.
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
  DailyRoutine,
  ClientMetric,
  ScheduledEvent,
  WriteBuffer,
} from './models.js';

const PORT = parseInt(process.env.PORT || '4000', 10);
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-production';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
const FLUSH_INTERVAL = parseInt(process.env.CACHE_FLUSH_INTERVAL_MS || '5000', 10);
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

const redis = createRedisClient('core-redis');
const redisPub = createRedisClient('core-pub');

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

/* ─── Write-Through Cache Buffer ─────────────────────────────────── */
const writeBuffer = new Map();

function bufferWrite(key, entry) {
  const existing = writeBuffer.get(key);
  if (existing) {
    writeBuffer.set(key, { ...existing, ...entry, payload: { ...existing.payload, ...entry.payload } });
  } else {
    writeBuffer.set(key, entry);
  }
}

async function flushWriteBuffer() {
  if (writeBuffer.size === 0) return;

  const batch = Array.from(writeBuffer.entries());
  writeBuffer.clear();

  const ops = batch.map(async ([key, entry]) => {
    try {
      const { collection, operation, payload, userId } = entry;

      if (collection === 'dailyRoutine') {
        await DailyRoutine.findOneAndUpdate(
          { userId: payload.userId, date: payload.date },
          { $set: payload },
          { upsert: true, new: true }
        );
      } else if (collection === 'userMacros') {
        await User.findByIdAndUpdate(payload.userId, {
          $set: { macroConsumed: payload.macroConsumed },
        });
      } else if (collection === 'clientMetric') {
        await ClientMetric.create(payload);
      } else if (collection === 'scheduledEvent') {
        await ScheduledEvent.findOneAndUpdate(
          { userId: payload.userId, eventType: payload.eventType },
          { $set: payload },
          { upsert: true, new: true }
        );
      }

      await WriteBuffer.create({
        userId,
        collection,
        operation,
        payload,
      });
    } catch (err) {
      console.error(`[flush] Failed key=${key}:`, err.message);
      writeBuffer.set(key, entry);
    }
  });

  await Promise.allSettled(ops);
  console.log(`[flush] Processed ${batch.length} buffered writes`);
}

setInterval(flushWriteBuffer, FLUSH_INTERVAL);

/* ─── Express App ──────────────────────────────────────────────────── */
const app = express();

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
  allowedHeaders: ['Content-Type', 'Authorization'],
};

app.use(cors(corsOptions));
app.use(express.json({ limit: '1mb' }));

/* ─── Health Check ───────────────────────────────────────────────── */
app.get('/health', async (_req, res) => {
  const health = {
    service: 'core-service',
    status: 'ok',
    timestamp: new Date().toISOString(),
    mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    redis: redis.status === 'ready' ? 'connected' : redis.status,
    bufferedWrites: writeBuffer.size,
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
app.post('/api/auth/send-otp', async (req, res) => {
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

app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const { sessionId, otp, identifier } = req.body;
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
        role: resolvedIdentifier.toLowerCase().includes('coach') ? 'coach' : 'user',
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
app.get('/api/user/profile', authenticate, async (req, res) => {
  const user = await User.findById(req.user.userId).select('-__v');
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json(user);
});

app.get('/api/user/routine/:date', authenticate, async (req, res) => {
  const { date } = req.params;
  const cacheKey = `routine:${req.user.userId}:${date}`;
  const cached = await redis.get(cacheKey);

  if (cached) return res.json(JSON.parse(cached));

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

app.patch('/api/user/routine/:date', authenticate, requireRole('user', 'coach'), async (req, res) => {
  const { date } = req.params;
  const { items, progressPercent } = req.body;
  const cacheKey = `routine:${req.user.userId}:${date}`;

  const payload = {
    userId: req.user.userId,
    date,
    items,
    progressPercent,
  };

  await redis.setex(cacheKey, 3600, JSON.stringify(payload));

  bufferWrite(`routine:${req.user.userId}:${date}`, {
    collection: 'dailyRoutine',
    operation: 'upsert',
    userId: req.user.userId,
    payload,
  });

  res.json({ success: true, cached: true });
});

app.patch('/api/user/macros', authenticate, async (req, res) => {
  const { macroConsumed } = req.body;
  const cacheKey = `macros:${req.user.userId}`;

  await redis.setex(cacheKey, 3600, JSON.stringify(macroConsumed));

  bufferWrite(`macros:${req.user.userId}`, {
    collection: 'userMacros',
    operation: 'update',
    userId: req.user.userId,
    payload: { userId: req.user.userId, macroConsumed },
  });

  res.json({ success: true, macroConsumed });
});

app.get('/api/user/events', authenticate, async (req, res) => {
  const cacheKey = `events:${req.user.userId}`;
  const cached = await redis.get(cacheKey);
  if (cached) return res.json(JSON.parse(cached));

  const events = await ScheduledEvent.find({ userId: req.user.userId, enabled: true });
  const defaultEvents = getDefaultScheduledEvents(req.user.userId);
  const merged = events.length ? events : defaultEvents;

  await redis.setex(cacheKey, 3600, JSON.stringify(merged));
  res.json(merged);
});

/* ─── Coach Routes ─────────────────────────────────────────────────── */
app.get('/api/coach/clients', authenticate, requireRole('coach'), async (req, res) => {
  const clients = await User.find({ role: 'user' }).select('displayName email macroTargets macroConsumed updatedAt');
  res.json(clients);
});

app.post('/api/coach/metrics', authenticate, requireRole('coach'), async (req, res) => {
  const { clientId, metricType, value, notes } = req.body;
  const payload = {
    coachId: req.user.userId,
    clientId,
    metricType,
    value,
    notes,
    loggedAt: new Date(),
  };

  bufferWrite(`metric:${uuidv4()}`, {
    collection: 'clientMetric',
    operation: 'insert',
    userId: req.user.userId,
    payload,
  });

  await redisPub.publish('gpluspro:coach:notification', JSON.stringify({
    type: 'metric_logged',
    coachId: req.user.userId,
    clientId,
    metricType,
    message: `Coach logged ${metricType} for client`,
    timestamp: new Date().toISOString(),
  }));

  res.json({ success: true, queued: true });
});

app.post('/api/coach/notify', authenticate, requireRole('coach'), async (req, res) => {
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

app.patch('/api/coach/client/:clientId/macros', authenticate, requireRole('coach'), async (req, res) => {
  const { macroTargets } = req.body;
  await User.findByIdAndUpdate(req.params.clientId, { $set: { macroTargets } });
  await redis.del(`macros:${req.params.clientId}`);
  res.json({ success: true });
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
