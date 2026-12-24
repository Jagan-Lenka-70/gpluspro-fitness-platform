/**
 * G+PRO Streams Consumer (Phase 3) — separate process from core/gateway.
 * Reads metric/routine/macros events from Redis Streams and applies them
 * to MongoDB with idempotent upserts. Scale by running more instances;
 * the consumer group distributes entries and XAUTOCLAIM recovers entries
 * from crashed instances. ACK only after the MongoDB write succeeds.
 */
import 'dotenv/config';
import Redis from 'ioredis';
import mongoose from 'mongoose';
import os from 'node:os';
import { ClientMetric, DailyRoutine, User } from './models.js';
import { createConsumer, createMongoBatchApplier, streamConfigFromEnv } from './streams.js';
import { createMetrics } from './metrics.js';
import { createServer } from 'node:http';

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
const redis = new Redis(redisUrl, {
  maxRetriesPerRequest: null, // blocking XREADGROUP must not time out retries
  enableReadyCheck: true,
  ...(redisUrl.startsWith('rediss://') && { tls: {} }),
});
redis.on('error', (err) => console.error('[consumer] Redis error:', err.message));

await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/gpluspro_fitness');
console.log('[consumer] MongoDB connected');
await ClientMetric.init(); // ensure unique eventId index exists before consuming

const metrics = createMetrics('consumer');
const streamCfg = streamConfigFromEnv();
const consumer = createConsumer({
  redis,
  applyBatch: createMongoBatchApplier({ ClientMetric, DailyRoutine, User }),
  config: streamCfg,
  onEvent: (action, type, count) => metrics.streamEvent(action, type, count),
  consumerName: process.env.CONSUMER_NAME || `${os.hostname()}-${process.pid}`,
});

// Prometheus scrape endpoint (internal only). Pending gauge refreshes on
// scrape from XPENDING summary: [count, minId, maxId, [[consumer, n]]].
const METRICS_PORT = parseInt(process.env.METRICS_PORT || '9100', 10);
const metricsHandler = metrics.metricsHandler(async () => {
  const summary = await redis.xpending(streamCfg.stream, streamCfg.group);
  metrics.setStreamPending(Number(summary?.[0] ?? 0));
});
const metricsServer = createServer((req, res) => {
  if (req.url === '/metrics') {
    // Adapt node:http res to the express-like handler shape.
    res.set = (k, v) => res.setHeader(k, v);
    metricsHandler(req, res);
  } else if (req.url === '/health') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ service: 'consumer-service', status: 'ok', stats: consumer.getStats() }));
  } else { res.statusCode = 404; res.end('not found'); }
});
metricsServer.listen(METRICS_PORT, () =>
  console.log(`[consumer] metrics on :${METRICS_PORT}/metrics`));

// Periodic counters: Phase 4 benchmark reads events vs writeOps from here
// (and from crash/load test scripts) instead of trusting a claimed number.
const statsTimer = setInterval(() => {
  console.log('[consumer] stats', JSON.stringify(consumer.getStats()));
}, 30000);
statsTimer.unref?.();

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[consumer] ${signal} received, finishing current batch then exiting`);
  consumer.stop(); // loop exits after in-flight poll/reclaim; unacked stay pending
  clearInterval(statsTimer);
  metricsServer.close();
  console.log('[consumer] final stats', JSON.stringify(consumer.getStats()));
  try { await mongoose.disconnect(); } catch { /* already closed */ }
  redis.disconnect();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

await consumer.run();
