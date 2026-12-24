/**
 * Aggregate per-generator socket-load result JSONs into one summary.
 *
 *   node load/aggregate-socket-results.js results/socket-load-gen-*.json
 *   (PowerShell: node load/aggregate-socket-results.js (Get-ChildItem results\socket-load-gen-*.json).FullName)
 *
 * Sustained/disconnect/error counts are summed. Latency percentiles are
 * merged EXACTLY from raw connectLatenciesMs samples when generators
 * provide them; for older result files without raw samples, percentiles
 * fall back to a count-weighted average of per-generator percentiles
 * (approximation, labelled as such in the output).
 * Writes results/socket-load-aggregate.json.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// Local copy of socket-load's summarize so aggregation has no socket.io dep.
export function summarize(values) {
  if (!values.length) return { count: 0, p50: null, p95: null, p99: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const pct = (p) => sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1))];
  return { count: values.length, p50: pct(50), p95: pct(95), p99: pct(99), max: sorted[sorted.length - 1] };
}

function weightedPercentile(results, field, p) {
  let num = 0; let den = 0;
  for (const r of results) {
    const s = r[field];
    if (s && s.count && s[p] != null) { num += s[p] * s.count; den += s.count; }
  }
  return den ? Math.round((num / den) * 10) / 10 : null;
}

function mergeLatency(results, summaryField, rawField) {
  const raw = results.flatMap((r) => (Array.isArray(r[rawField]) ? r[rawField] : []));
  const totalCount = results.reduce((a, r) => a + (r[summaryField]?.count || 0), 0);
  if (raw.length && raw.length >= totalCount) {
    return { ...summarize(raw), method: 'exact (raw samples merged)' };
  }
  if (!totalCount) return null;
  return {
    count: totalCount,
    p50: weightedPercentile(results, summaryField, 'p50'),
    p95: weightedPercentile(results, summaryField, 'p95'),
    p99: weightedPercentile(results, summaryField, 'p99'),
    max: Math.max(...results.map((r) => r[summaryField]?.max ?? 0)),
    method: 'approximate (count-weighted average of per-generator percentiles; raw samples missing)',
  };
}

export function aggregateResults(results) {
  if (!results.length) throw new Error('no generator results to aggregate');
  const sum = (f) => results.reduce((a, r) => a + (r[f] || 0), 0);
  return {
    test: 'socket-load-aggregate',
    ranAt: new Date().toISOString(),
    generators: results.length,
    generatorIds: results.map((r) => r.generatorId || r.clientMachine?.hostname || 'unknown'),
    targets: [...new Set(results.map((r) => r.target))],
    requestedConnections: sum('requestedConnections'),
    maxConcurrentSustained: sum('maxConcurrentSustained'),
    connectedAtHoldEnd: sum('connectedAtHoldEnd'),
    disconnectsDuringHold: sum('disconnectsDuringHold'),
    connectErrors: sum('connectErrors'),
    rampMs: results[0].rampMs,
    holdMs: results[0].holdMs,
    connectLatencyMs: mergeLatency(results, 'connectLatencyMs', 'connectLatenciesMs'),
    notificationLatencyMs: mergeLatency(results, 'notificationLatencyMs', 'notificationLatenciesMs'),
    environmentNote:
      'Record gateway instance count, generator count/machine, Redis/Mongo location before quoting. Sustained total is the sum across generators; per-gateway figure = total / gateway instances only if load balanced evenly.',
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  if (!files.length) {
    console.error('usage: node load/aggregate-socket-results.js <result.json> [...]');
    process.exit(2);
  }
  const results = files.map((f) => JSON.parse(readFileSync(f, 'utf8')));
  const summary = aggregateResults(results);
  const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'results', 'socket-load-aggregate.json');
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}
