/**
 * Socket.io connection/notification load test (Phase 4).
 * k6 has no first-class Socket.io client, so this is a Node script using
 * socket.io-client (backend devDependency, resolved from backend/).
 *
 *   node load/socket-load.js   (after: cd backend && npm ci)
 * Env: GATEWAY_URL=http://localhost:4001 TOKEN=<jwt> (required)
 *      CONNECTIONS=1000 RAMP_MS=10000 HOLD_MS=30000 NOTIFY=1 (coach token:
 *      periodically emits coach:notify and measures alarm:trigger latency)
 *
 * Reports connect success, connect-latency p50/p95/p99, max concurrent
 * sustained, disconnects during hold, and notification latency when NOTIFY.
 * Env also: RESULT_FILE (path; {hostname} placeholder supported, for
 * multi-container generators), GENERATOR_ID (label in result JSON).
 * Writes results/socket-load-latest.json by default. It measures whatever the target
 * actually sustains — no connection count is claimed until a run shows it.
 */
import { createRequire } from 'node:module';
// socket.io-client is a backend devDependency; resolve it from backend/
// so this script works from the repo root without a second install.
const { io } = createRequire(new URL('../backend/package.json', import.meta.url))('socket.io-client');
import { writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export function summarize(values) {
  return {
    count: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
    max: values.length ? Math.max(...values) : null,
  };
}

async function main() {
  const url = process.env.GATEWAY_URL || 'http://localhost:4001';
  const token = process.env.TOKEN;
  const connections = parseInt(process.env.CONNECTIONS || '1000', 10);
  const rampMs = parseInt(process.env.RAMP_MS || '10000', 10);
  const holdMs = parseInt(process.env.HOLD_MS || '30000', 10);
  const notify = process.env.NOTIFY === '1';
  if (!token) {
    console.error('TOKEN env (a valid JWT) is required — gateway rejects unauthenticated sockets.');
    process.exit(2);
  }

  const sockets = [];
  const connectLatencies = [];
  const notifyLatencies = [];
  let connected = 0;
  let maxConcurrent = 0;
  let disconnectsDuringHold = 0;
  let connectErrors = 0;
  let holding = false;
  const startedAt = new Date().toISOString();
  const interval = connections > 0 ? rampMs / connections : 0;

  await new Promise((resolve) => {
    let launched = 0;
    const timer = setInterval(() => {
      if (launched >= connections) { clearInterval(timer); resolve(); return; }
      launched += 1;
      const t0 = Date.now();
      const socket = io(url, {
        auth: { token },
        transports: ['websocket'],
        reconnection: false,
        timeout: 10000,
      });
      sockets.push(socket);
      socket.on('connect', () => {
        connected += 1;
        maxConcurrent = Math.max(maxConcurrent, connected);
        connectLatencies.push(Date.now() - t0);
      });
      socket.on('disconnect', () => {
        connected -= 1;
        if (holding) disconnectsDuringHold += 1;
      });
      socket.on('connect_error', () => { connectErrors += 1; });
      if (notify) {
        socket.on('alarm:trigger', (payload) => {
          const sentAt = Date.parse(payload?.timestamp || '');
          if (Number.isFinite(sentAt)) notifyLatencies.push(Date.now() - sentAt);
        });
      }
    }, interval);
  });

  // Let in-flight handshakes settle, then hold and (optionally) notify.
  await new Promise((r) => setTimeout(r, 2000));
  holding = true;
  let notifyTimer = null;
  if (notify && sockets.length) {
    notifyTimer = setInterval(() => {
      sockets[0].emit('coach:notify', { broadcast: true, message: 'load-test' });
    }, 1000);
  }
  await new Promise((r) => setTimeout(r, holdMs));
  if (notifyTimer) clearInterval(notifyTimer);
  holding = false;

  const summary = {
    test: 'socket-load',
    ranAt: startedAt,
    target: url,
    generatorId: process.env.GENERATOR_ID || os.hostname(),
    requestedConnections: connections,
    connectErrors,
    maxConcurrentSustained: maxConcurrent,
    connectedAtHoldEnd: connected,
    disconnectsDuringHold,
    rampMs,
    holdMs,
    connectLatencyMs: summarize(connectLatencies),
    // Raw samples so aggregate-socket-results.js can merge percentiles
    // exactly across generators instead of approximating.
    connectLatenciesMs: connectLatencies,
    notificationLatenciesMs: notify ? notifyLatencies : undefined,
    notificationLatencyMs: notify ? summarize(notifyLatencies) : null,
    clientMachine: {
      hostname: os.hostname(),
      cpus: os.cpus().length,
      totalMemGb: Math.round(os.totalmem() / 1e9),
      platform: os.platform(),
    },
    environmentNote:
      'Record gateway instance count, Redis/Mongo location and server machine before quoting these numbers.',
  };

  for (const s of sockets) s.disconnect();
  const resultFile = (process.env.RESULT_FILE
    || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'results', 'socket-load-latest.json'))
    .replace('{hostname}', os.hostname());
  mkdirSync(path.dirname(resultFile), { recursive: true });
  writeFileSync(resultFile, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
