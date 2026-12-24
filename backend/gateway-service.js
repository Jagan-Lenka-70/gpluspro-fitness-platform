/**
 * G+PRO Fitness Platform — WebSocket Cluster Gateway
 * Socket.io with @socket.io/redis-adapter for cross-node horizontal sync.
 */
import 'dotenv/config';
import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import jwt from 'jsonwebtoken';
import cors from 'cors';
import { createMetrics } from './metrics.js';

const GATEWAY_PORT = parseInt(process.env.GATEWAY_PORT || '4001', 10);
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-production';
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';

/* ─── Redis Clients (pub/sub pair for adapter) ───────────────────── */
function createRedisClient(label) {
  const url = process.env.REDIS_URL || 'redis://localhost:6379';
  const isTls = url.startsWith('rediss://');

  const client = new Redis(url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    ...(isTls && { tls: {} }),
  });

  client.on('error', (err) => console.error(`[gateway:${label}] Redis error:`, err.message));
  client.on('connect', () => console.log(`[gateway:${label}] Redis connected`));
  return client;
}

const metrics = createMetrics('gateway');
const pubClient = createRedisClient('pub');
const subClient = pubClient.duplicate();
const alarmSubClient = createRedisClient('alarm-sub');

/* ─── Express + HTTP Server ────────────────────────────────────────── */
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
};

app.use(cors(corsOptions));
app.use(metrics.httpMiddleware);
// Internal Prometheus scrape only — do not expose publicly in production.
app.get('/metrics', metrics.metricsHandler());

app.get('/health', (_req, res) => {
  res.json({
    service: 'gateway-service',
    status: 'ok',
    timestamp: new Date().toISOString(),
    redis: pubClient.status === 'ready' ? 'connected' : pubClient.status,
    connectedSockets: io.engine?.clientsCount ?? 0,
  });
});

const httpServer = createServer(app);

/* ─── Socket.io with Redis Adapter ───────────────────────────────── */
const io = new Server(httpServer, {
  cors: {
    origin: (() => {
      const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
      return [
        frontendUrl,
        'http://localhost:5173',
        'http://127.0.0.1:5173',
        process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null,
        ...(process.env.CORS_ALLOWED_ORIGINS?.split(',').filter(Boolean) || []),
      ].filter(Boolean);
    })(),
    methods: ['GET', 'POST'],
    credentials: true,
  },
  transports: ['websocket', 'polling'],
  pingInterval: 25000,
  pingTimeout: 20000,
  maxHttpBufferSize: 1e6,
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000,
    skipMiddlewares: true,
  },
});

io.adapter(createAdapter(pubClient, subClient));

/* ─── JWT Socket Authentication ──────────────────────────────────── */
io.use((socket, next) => {
  const token = socket.handshake.auth?.token || socket.handshake.query?.token;
  if (!token) {
    return next(new Error('Authentication required'));
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    socket.userId = decoded.userId;
    socket.userRole = decoded.role;
    next();
  } catch {
    next(new Error('Invalid token'));
  }
});

/* ─── Connection Handler ─────────────────────────────────────────── */
const clusterStats = { connections: 0, nodeId: process.env.NODE_ID || `node-${process.pid}` };

io.on('connection', (socket) => {
  clusterStats.connections += 1;
  metrics.setSocketConnections(clusterStats.connections);

  socket.join(`user:${socket.userId}`);
  if (socket.userRole === 'coach') {
    socket.join('coaches');
  }

  socket.emit('cluster:status', {
    connected: true,
    nodeId: clusterStats.nodeId,
    clusterGateway: 'G+PRO Cluster Gateway',
    timestamp: new Date().toISOString(),
  });

  socket.on('routine:update', (data) => {
    socket.to(`user:${socket.userId}`).emit('routine:sync', data);
  });

  socket.on('macro:update', (data) => {
    socket.to(`user:${socket.userId}`).emit('macro:sync', data);
  });

  socket.on('coach:notify', (data) => {
    if (socket.userRole !== 'coach') return;
    pubClient.publish('gpluspro:alarms', JSON.stringify({
      ...data,
      source: 'coach-socket',
      timestamp: new Date().toISOString(),
    }));
  });

  socket.on('ai:coach:message', (data) => {
    const responses = [
      'Based on your macro profile, increase protein intake by 15g post-workout for optimal recovery.',
      'Your cardio consistency is strong. Consider adding 2 HIIT sessions this week for fat oxidation.',
      'Hydration check: aim for 3.5L today given your training volume.',
      'Sleep is your secret weapon — 7.5+ hours will amplify your strength gains this cycle.',
      'Your supplement timing looks good. Take creatine within 30 min of your strength session.',
    ];
    const response = responses[Math.floor(Math.random() * responses.length)];

    let index = 0;
    const stream = setInterval(() => {
      if (index < response.length) {
        socket.emit('ai:coach:stream', { chunk: response[index], done: false });
        index += 1;
      } else {
        socket.emit('ai:coach:stream', { chunk: '', done: true, full: response });
        clearInterval(stream);
      }
    }, 30);
  });

  socket.on('disconnect', () => {
    clusterStats.connections -= 1;
    metrics.setSocketConnections(clusterStats.connections);
  });
});

/* ─── Redis Pub/Sub → Socket.io Broadcast ────────────────────────── */
alarmSubClient.subscribe('gpluspro:alarms', 'gpluspro:coach:notification');

alarmSubClient.on('message', (channel, message) => {
  try {
    const payload = JSON.parse(message);
    // Notification latency: publish timestamp (core sets it) -> socket emit.
    const sentAt = Date.parse(payload.timestamp || payload.sentAt || '');
    if (Number.isFinite(sentAt)) {
      metrics.observeNotification(channel, (Date.now() - sentAt) / 1000);
    }

    if (channel === 'gpluspro:alarms') {
      if (payload.broadcast) {
        io.emit('alarm:trigger', payload);
      } else if (payload.userId) {
        io.to(`user:${payload.userId}`).emit('alarm:trigger', payload);
      } else {
        io.emit('alarm:trigger', payload);
      }
    }

    if (channel === 'gpluspro:coach:notification') {
      io.to('coaches').emit('coach:notification', payload);
    }
  } catch (err) {
    console.error('[gateway] Pub/sub parse error:', err.message);
  }
});

/* ─── Cluster Health Broadcast ───────────────────────────────────── */
setInterval(() => {
  io.emit('cluster:heartbeat', {
    nodeId: clusterStats.nodeId,
    activeConnections: clusterStats.connections,
    totalSockets: io.engine?.clientsCount ?? 0,
    timestamp: new Date().toISOString(),
  });
}, 30000);

httpServer.listen(GATEWAY_PORT, () => {
  console.log(`[gateway] G+PRO WebSocket Gateway running on port ${GATEWAY_PORT}`);
  console.log(`[gateway] Redis adapter active — horizontal cluster sync enabled`);
  console.log(`[gateway] CORS allowed origin: ${FRONTEND_URL}`);
});
