/**
 * Crash test (Phase 3): prove 0 lost / 0 duplicate metric events while the
 * consumer is repeatedly killed with SIGKILL (kill -9 equivalent) mid-work.
 *
 * Run against the compose stack (mongo+redis up, core not required):
 *   docker compose up -d mongo redis
 *   cd backend && node scripts/crash-test.js --events 200 --kills 10
 * Env: REDIS_URL, MONGODB_URI (defaults localhost). Refuses non-local
 * targets unless --allow-remote is passed. Each run uses a unique eventId
 * prefix, so reruns are safe; --cleanup deletes this run's documents after.
 * Writes results/crash-test-latest.json and prints the same JSON summary.
 *
 * How it works: publish N metric.created events (+ a few exact duplicates
 * to exercise idempotency), start consumer-service as a child process,
 * SIGKILL it K times at intervals (restarting each time), then let a final
 * consumer drain the stream. Assert MongoDB holds exactly N documents with
 * N unique eventIds for this run.
 */
import Redis from 'ioredis';
import mongoose from 'mongoose';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClientMetric } from '../models.js';
import { publishEvent, streamConfigFromEnv } from '../streams.js';

const args = Object.fromEntries(
  process.argv.slice(2).map((a, i, arr) => a.startsWith('--')
    ? [a.slice(2), arr[i + 1]?.startsWith('--') || arr[i + 1] === undefined ? true : arr[i + 1]]
    : [a, true]),
);
const EVENTS = parseInt(args.events || '200', 10);
const KILLS = parseInt(args.kills || '10', 10);
const DUPLICATES = parseInt(args.duplicates || '10', 10);
const KILL_INTERVAL_MS = parseInt(args['kill-interval-ms'] || '400', 10);
const DRAIN_TIMEOUT_MS = parseInt(args['drain-timeout-ms'] || '120000', 10);
const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
const mongoUri = process.env.MONGODB_URI || 'mongodb://localhost:27017/gpluspro_fitness';

function assertLocal(url, label) {
  const host = new URL(url.replace(/^mongodb(\+srv)?:/, 'http:').replace(/^rediss?:/, 'http:')).hostname;
  if (!args['allow-remote'] && !['localhost', '127.0.0.1', 'mongo', 'redis'].includes(host)) {
    throw new Error(`${label} host "${host}" is not local; pass --allow-remote to override`);
  }
}
assertLocal(redisUrl, 'REDIS_URL');
assertLocal(mongoUri, 'MONGODB_URI');

const runId = `crash-${Date.now()}`;
const cfg = streamConfigFromEnv();
const backendDir = path.dirname(fileURLToPath(import.meta.url)) + '/..';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const redis = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
await mongoose.connect(mongoUri);
await ClientMetric.init();

let consumerChild = null;
function startConsumer() {
  consumerChild = spawn(process.execPath, ['consumer-service.js'], {
    cwd: backendDir,
    env: {
      ...process.env,
      REDIS_URL: redisUrl,
      MONGODB_URI: mongoUri,
      // Small batches + fast reclaim make kills land mid-processing and
      // recovery observable within the test's lifetime.
      STREAM_BATCH_SIZE: '20',
      STREAM_BATCH_WINDOW_MS: '50',
      STREAM_RECLAIM_IDLE_MS: '1000',
      CONSUMER_NAME: `crash-test-${runId}`,
      METRICS_PORT: '19100',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  consumerChild.stdout.on('data', (d) => process.stdout.write(`[consumer] ${d}`));
  consumerChild.stderr.on('data', (d) => process.stderr.write(`[consumer] ${d}`));
  return consumerChild;
}

async function runCount() {
  const docs = await ClientMetric.find({ eventId: new RegExp(`^${runId}-`) }).select('eventId').lean();
  return { total: docs.length, unique: new Set(docs.map((d) => d.eventId)).size };
}

const startedAt = new Date();
try {
  // Publish first so the consumer has a backlog to be killed inside of.
  const clientId = new mongoose.Types.ObjectId().toString();
  for (let i = 0; i < EVENTS; i += 1) {
    await publishEvent(redis, {
      stream: cfg.stream,
      type: 'metric.created',
      eventId: `${runId}-${i}`,
      payload: {
        clientId, metricType: 'weight', value: 60 + (i % 40),
        notes: `crash-test ${runId}`, status: 'verified',
        submittedBy: clientId, loggedAt: new Date().toISOString(),
      },
    });
  }
  // Exact duplicates: same eventId must still yield one document.
  for (let i = 0; i < DUPLICATES; i += 1) {
    await publishEvent(redis, {
      stream: cfg.stream, type: 'metric.created', eventId: `${runId}-${i}`,
      payload: {
        clientId, metricType: 'weight', value: 999, notes: 'duplicate delivery',
        status: 'verified', submittedBy: clientId, loggedAt: new Date().toISOString(),
      },
    });
  }
  console.log(`[crash-test] published ${EVENTS} events + ${DUPLICATES} duplicates, run=${runId}`);

  let killsDone = 0;
  startConsumer();
  while (killsDone < KILLS) {
    await sleep(KILL_INTERVAL_MS);
    if (consumerChild && consumerChild.exitCode === null) {
      consumerChild.kill('SIGKILL'); // no cleanup: pending entries must be reclaimed
      killsDone += 1;
      console.log(`[crash-test] SIGKILL #${killsDone}`);
      await sleep(150);
      startConsumer();
    }
  }

  const deadline = Date.now() + DRAIN_TIMEOUT_MS;
  let counts = await runCount();
  while ((counts.unique < EVENTS) && Date.now() < deadline) {
    await sleep(1000);
    counts = await runCount();
    console.log(`[crash-test] draining: ${counts.unique}/${EVENTS} unique docs`);
  }

  const summary = {
    runId,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    eventsPublished: EVENTS,
    duplicatesPublished: DUPLICATES,
    consumerKills: killsDone,
    documentsInMongo: counts.total,
    uniqueEventIds: counts.unique,
    lost: EVENTS - counts.unique,
    duplicates: counts.total - counts.unique,
    pass: counts.unique === EVENTS && counts.total === EVENTS,
    environment: { redis: redisUrl.replace(/\/\/.*@/, '//***@'), mongo: mongoUri.replace(/\/\/.*@/, '//***@'), stream: cfg.stream, group: cfg.group },
  };
  const resultsDir = path.join(backendDir, '..', 'results');
  mkdirSync(resultsDir, { recursive: true });
  writeFileSync(path.join(resultsDir, 'crash-test-latest.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));

  if (args.cleanup) {
    const { deletedCount } = await ClientMetric.deleteMany({ eventId: new RegExp(`^${runId}-`) });
    console.log(`[crash-test] cleanup deleted ${deletedCount} docs`);
  }
  process.exitCode = summary.pass ? 0 : 1;
} finally {
  if (consumerChild && consumerChild.exitCode === null) consumerChild.kill('SIGTERM');
  redis.disconnect();
  await mongoose.disconnect();
}
