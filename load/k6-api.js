// k6 API load test (Phase 4). Measures — does not assume — API latency.
// Run:  k6 run load/k6-api.js
// Env:  TARGET=http://localhost:4000  TOKEN=<jwt, optional: enables authed reads>
//       PEAK_VUS=100  RAMP=30s  HOLD=1m  P95_MS=140 (threshold; failing it is a result)
// Summary JSON is written to results/k6-api-summary.json. Record the machine,
// compose services and instance counts alongside it (see README Phase 4) —
// a p95 without an environment is not a defensible number.
// NOTE: k6 scripts use k6's own runtime/imports; they are not plain Node.
import http from 'k6/http';
import { check, sleep } from 'k6';

const TARGET = __ENV.TARGET || 'http://localhost:4000';
const TOKEN = __ENV.TOKEN || '';
const PEAK_VUS = parseInt(__ENV.PEAK_VUS || '100', 10);
const P95_MS = parseInt(__ENV.P95_MS || '140', 10);

export const options = {
  stages: [
    { duration: __ENV.RAMP || '30s', target: PEAK_VUS },
    { duration: __ENV.HOLD || '1m', target: PEAK_VUS },
    { duration: '15s', target: 0 },
  ],
  thresholds: {
    http_req_duration: [`p(95)<${P95_MS}`],
    http_req_failed: ['rate<0.01'],
  },
};

export default function () {
  const health = http.get(`${TARGET}/health`);
  check(health, { 'health 200': (r) => r.status === 200 });

  if (TOKEN) {
    const headers = { Authorization: `Bearer ${TOKEN}` };
    const profile = http.get(`${TARGET}/api/user/profile`, { headers });
    check(profile, { 'profile 200': (r) => r.status === 200 });
    const metrics = http.get(`${TARGET}/api/user/metrics`, { headers });
    check(metrics, { 'metrics 200': (r) => r.status === 200 });
    const routine = http.get(
      `${TARGET}/api/user/routine/${new Date().toISOString().slice(0, 10)}`,
      { headers },
    );
    check(routine, { 'routine 200': (r) => r.status === 200 });
  }
  sleep(1);
}

export function handleSummary(data) {
  const summary = {
    test: 'k6-api',
    ranAt: new Date().toISOString(),
    target: TARGET,
    peakVus: PEAK_VUS,
    authenticated: Boolean(TOKEN),
    p95ThresholdMs: P95_MS,
    httpReqDurationMs: data.metrics.http_req_duration?.values,
    httpReqFailedRate: data.metrics.http_req_failed?.values?.rate,
    iterations: data.metrics.iterations?.values?.count,
    environmentNote:
      'Fill in machine, CPU/RAM, compose services and instance counts before quoting these numbers.',
  };
  return {
    stdout: `${JSON.stringify(summary, null, 2)}\n`,
    'results/k6-api-summary.json': JSON.stringify(summary, null, 2),
  };
}
