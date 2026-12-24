// Phase 5 tests: benchmark profiles + round-trips, socket aggregate,
// load compose files. No live Docker/Mongo needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROFILES, generateWorkload, runBenchmark } from '../scripts/write-benchmark.js';
import { aggregateResults } from '../../load/aggregate-socket-results.js';

const backendDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = path.join(backendDir, '..');

test('mixed profile reproduces 48% and reports round-trips', async () => {
  const p = PROFILES.mixed;
  const r = await runBenchmark({
    events: generateWorkload(1000, { users: p.users, snapshotShare: p.snapshotShare }),
    batchSize: p.defaultBatchSize,
  });
  assert.equal(r.reductionPercent, 48);
  assert.equal(r.batchedWriteOps, 520);
  assert.equal(r.directWriteCommands, 1000);
  assert.equal(r.bulkWriteCommands, 30); // 10 batches x 3 collections
  assert.equal(r.roundTripReductionPercent, 97);
});

test('high-frequency profile exceeds 80% op reduction, documented trade-off', async () => {
  const p = PROFILES['high-frequency'];
  assert.match(p.workload, /90%/);
  assert.match(p.tradeOff, /visibility|eventually consistent/);
  const r = await runBenchmark({
    events: generateWorkload(1000, { users: p.users, snapshotShare: p.snapshotShare }),
    batchSize: p.defaultBatchSize,
  });
  assert.ok(r.reductionPercent >= 80, `got ${r.reductionPercent}`);
  assert.equal(r.bulkWriteCommands, 3); // one batch x 3 collections
  assert.ok(r.roundTripReductionPercent > r.reductionPercent);
});

test('aggregate sums counts and merges latency exactly from raw samples', () => {
  const gen = (id, lat) => ({
    generatorId: id, target: 'http://gateway:4001',
    requestedConnections: 2000, maxConcurrentSustained: 2000,
    connectedAtHoldEnd: 1999, disconnectsDuringHold: 1, connectErrors: 0,
    rampMs: 20000, holdMs: 30000,
    connectLatencyMs: { count: lat.length, p50: 5, p95: 9, p99: 10, max: 10 },
    connectLatenciesMs: lat, notificationLatencyMs: null,
  });
  const agg = aggregateResults([
    gen('a', Array(100).fill(10)), gen('b', Array(100).fill(20)),
    gen('c', Array(100).fill(10)), gen('d', Array(100).fill(20)),
  ]);
  assert.equal(agg.generators, 4);
  assert.equal(agg.requestedConnections, 8000);
  assert.equal(agg.maxConcurrentSustained, 8000);
  assert.equal(agg.disconnectsDuringHold, 4);
  assert.equal(agg.connectLatencyMs.count, 400);
  assert.equal(agg.connectLatencyMs.p50, 10);
  assert.equal(agg.connectLatencyMs.max, 20);
  assert.match(agg.connectLatencyMs.method, /exact/);
});

test('aggregate falls back to weighted percentiles without raw samples', () => {
  const gen = (p95) => ({
    target: 'http://gateway:4001', requestedConnections: 100,
    maxConcurrentSustained: 100, connectedAtHoldEnd: 100,
    disconnectsDuringHold: 0, connectErrors: 0, rampMs: 1, holdMs: 1,
    connectLatencyMs: { count: 100, p50: p95 - 5, p95, p99: p95 + 5, max: p95 + 10 },
    notificationLatencyMs: null,
  });
  const agg = aggregateResults([gen(10), gen(20)]);
  assert.equal(agg.connectLatencyMs.p95, 15);
  assert.match(agg.connectLatencyMs.method, /approximate/);
});

test('load compose files: generators, env token, gateway port reset', () => {
  for (const f of ['load/Dockerfile', 'load/aggregate-socket-results.js',
    'docker-compose.load.yml', 'docker-compose.scale.yml']) {
    assert.ok(existsSync(path.join(rootDir, f)), `missing ${f}`);
  }
  const load = readFileSync(path.join(rootDir, 'docker-compose.load.yml'), 'utf8');
  assert.match(load, /loadgen:/);
  assert.match(load, /env_file:[\s\S]*\.env\.load/);
  assert.match(load, /GATEWAY_URL: http:\/\/gateway:4001/);
  assert.match(load, /\{hostname\}/);
  const scale = readFileSync(path.join(rootDir, 'docker-compose.scale.yml'), 'utf8');
  assert.match(scale, /ports: !reset \[\]/);
  const gitignore = readFileSync(path.join(rootDir, '.gitignore'), 'utf8');
  assert.match(gitignore, /^\.env\.load$/m);
  const sock = readFileSync(path.join(rootDir, 'load/socket-load.js'), 'utf8');
  assert.match(sock, /RESULT_FILE/);
  assert.match(sock, /connectLatenciesMs/);
});
