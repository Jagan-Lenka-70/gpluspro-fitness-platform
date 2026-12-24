// Phase 4 tests: metrics format/cardinality, benchmark counting,
// dashboard validity, load-script sanity. No live Prometheus/k6 needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMetrics, normalizeRoute, routeLabel } from '../metrics.js';
import { generateWorkload, runBenchmark } from '../scripts/write-benchmark.js';

const backendDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = path.join(backendDir, '..');

test('metrics registry renders prometheus text with our series', async () => {
  const m = createMetrics('test');
  m.cacheHit('routine');
  m.cacheMiss('routine');
  m.rateLimitRejected('auth');
  m.streamEvent('publish', 'metric.created');
  m.setSocketConnections(3);
  m.setStreamPending(2);
  m.observeNotification('gpluspro:alarms', 0.02);
  const text = await m.registry.metrics();
  for (const name of [
    'gpluspro_http_request_duration_seconds',
    'gpluspro_http_requests_total',
    'gpluspro_cache_operations_total',
    'gpluspro_rate_limit_rejections_total',
    'gpluspro_stream_events_total',
    'gpluspro_stream_pending_entries',
    'gpluspro_socket_connections',
    'gpluspro_notification_latency_seconds',
    'gpluspro_nodejs_eventloop_lag_seconds',
  ]) {
    assert.ok(text.includes(name), `missing metric ${name}`);
  }
  assert.match(text, /gpluspro_cache_operations_total\{[^}]*result="hit"[^}]*\} 1/);
  assert.match(text, /service="test"/);
});

test('http middleware records route pattern, not raw url', async () => {
  const m = createMetrics('test-http');
  const handlers = {};
  const req = {
    method: 'GET',
    baseUrl: '',
    route: { path: '/api/user/routine/:date' },
    url: '/api/user/routine/2026-12-24',
  };
  const res = { statusCode: 200, on: (ev, fn) => { handlers[ev] = fn; } };
  await new Promise((resolve) => m.httpMiddleware(req, res, resolve));
  handlers.finish();
  const text = await m.registry.metrics();
  assert.ok(text.includes('route="/api/user/routine/:date"'));
  assert.ok(!text.includes('2026-12-24'), 'raw date leaked into label');
});

test('route label cardinality guard collapses ids and unmatched', () => {
  assert.equal(normalizeRoute('/api/coach/clients/507f1f77bcf86cd799439011/end'),
    '/api/coach/clients/:param/end');
  assert.equal(normalizeRoute('/api/user/routine/2026-12-24'), '/api/user/routine/:param');
  assert.equal(normalizeRoute(''), 'unmatched');
  assert.equal(routeLabel({}), 'unmatched');
  assert.equal(routeLabel({ baseUrl: '/api', route: { path: '/user/metrics' } }), '/api/user/metrics');
});

test('write benchmark counts direct vs batched ops on documented workload', async () => {
  const events = generateWorkload(1000);
  assert.equal(events.length, 1000);
  const r = await runBenchmark({ events, batchSize: 100 });
  assert.equal(r.directWriteOps, 1000);
  assert.ok(r.batchedWriteOps < r.directWriteOps);
  assert.equal(r.batchedWriteOps + r.coalesced, 1000);
  assert.equal(r.reductionPercent, Math.round((1 - r.batchedWriteOps / 1000) * 1000) / 10);
  // Metric logs are append-only: at least the 400 metric events survive.
  assert.ok(r.batchedWriteOps >= 400);
});

test('grafana dashboard JSON valid with expected panels and datasource', () => {
  const dash = JSON.parse(readFileSync(
    path.join(rootDir, 'monitoring/grafana/dashboards/gpluspro-overview.json'), 'utf8'));
  assert.equal(dash.uid, 'gpluspro-overview');
  assert.ok(dash.panels.length >= 10);
  const titles = dash.panels.map((p) => p.title).join(' | ');
  for (const kw of ['p95', 'Socket', 'pending', 'Cache hit', 'Rate-limit', 'memory']) {
    assert.ok(titles.includes(kw), `dashboard missing panel: ${kw}`);
  }
  for (const p of dash.panels) {
    assert.equal(p.datasource.uid, 'prometheus');
    assert.ok(p.targets.length >= 1 && p.targets[0].expr.includes('gpluspro_'));
  }
  const ds = readFileSync(
    path.join(rootDir, 'monitoring/grafana/provisioning/datasources/prometheus.yml'), 'utf8');
  assert.match(ds, /uid: prometheus/);
  assert.match(ds, /http:\/\/prometheus:9090/);
});

test('load scripts exist with thresholds and honest result files', () => {
  const k6 = readFileSync(path.join(rootDir, 'load/k6-api.js'), 'utf8');
  assert.match(k6, /thresholds/);
  assert.match(k6, /p\(95\)/);
  assert.match(k6, /results\/k6-api-summary\.json/);
  const sock = readFileSync(path.join(rootDir, 'load/socket-load.js'), 'utf8');
  assert.match(sock, /maxConcurrentSustained/);
  assert.match(sock, /socket-load-latest\.json/);
  assert.ok(existsSync(path.join(backendDir, 'scripts/write-benchmark.js')));
});

test('prometheus scrapes core, gateway and consumer', () => {
  const prom = readFileSync(path.join(rootDir, 'monitoring/prometheus.yml'), 'utf8');
  for (const target of ['core:4000', 'gateway:4001', 'consumer:9100']) {
    assert.ok(prom.includes(target), `prometheus missing ${target}`);
  }
  const compose = readFileSync(path.join(rootDir, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /monitoring\/grafana\/provisioning/);
  assert.match(compose, /METRICS_PORT: "9100"/);
});

test('live verification workflow and host ports for crash test', () => {
  const wf = readFileSync(
    path.join(rootDir, '.github/workflows/live-verification.yml'), 'utf8');
  assert.match(wf, /workflow_dispatch/);
  assert.match(wf, /crash-test -- --events 200 --kills 10/);
  assert.match(wf, /write-benchmark -- --events 1000 --batch-size 100 --live/);
  assert.match(wf, /upload-artifact/);
  // Host scripts connect to localhost, so mongo/redis must publish
  // localhost-only ports in compose or the crash test cannot reach them.
  const compose = readFileSync(path.join(rootDir, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /127\.0\.0\.1:27017:27017/);
  assert.match(compose, /127\.0\.0\.1:6379:6379/);
});
