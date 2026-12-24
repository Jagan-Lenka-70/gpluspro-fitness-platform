// Phase 1 smoke tests: guard repo hygiene + infra files + health routes.
// Behavioural tests for auth/roles/streams arrive with those phases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const backendDir = path.dirname(fileURLToPath(import.meta.url)) + '/..';
const rootDir = backendDir + '/..';
const read = (p) => readFileSync(p, 'utf8');

test('core and gateway expose /health', () => {
  assert.match(read(`${backendDir}/core-service.js`), /app\.get\('\/health'/);
  assert.match(read(`${backendDir}/gateway-service.js`), /app\.get\('\/health'/);
});

test('infra files exist', () => {
  for (const f of [
    'docker-compose.yml',
    '.github/workflows/ci.yml',
    'backend/Dockerfile',
    'frontend/Dockerfile',
    'monitoring/prometheus.yml',
  ]) {
    assert.ok(existsSync(`${rootDir}/${f}`), `missing ${f}`);
  }
});

test('.gitignore keeps secrets and build output out', () => {
  const ignore = read(`${rootDir}/.gitignore`);
  assert.match(ignore, /^\.env$/m);
  assert.match(ignore, /node_modules\//);
  assert.match(ignore, /dist\//);
  assert.match(ignore, /!\.env\.example/);
});

test('compose defines all services', () => {
  const compose = read(`${rootDir}/docker-compose.yml`);
  for (const svc of ['mongo:', 'redis:', 'core:', 'gateway:', 'consumer:', 'frontend:', 'prometheus:', 'grafana:']) {
    assert.ok(compose.includes(svc), `compose missing ${svc}`);
  }
});
