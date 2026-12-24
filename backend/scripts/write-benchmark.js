/**
 * Write-reduction benchmark (Phase 4).
 *
 * Question: on the same workload, how many MongoDB write operations does
 * the stream consumer issue (batch + coalesce snapshots + bulkWrite)
 * versus writing every event directly (one write per event, the old path)?
 * Reduction = 1 - batchedWriteOps / directWriteOps.
 *
 * Default mode uses fake models that count bulkWrite operations — it
 * measures the coalescing logic exactly, without needing live MongoDB.
 * --live runs the same coalesced batches against real MongoDB (models from
 * models.js) and cleans up its own documents afterwards; write-op counting
 * is identical, only the sink is real.
 *
 *   node scripts/write-benchmark.js [--events 1000] [--batch-size 100] [--live]
 *                                   [--profile mixed|high-frequency|all]
 *
 * Profiles:
 *  - mixed (default, backward compatible): 60% snapshots / 40% append-only
 *    logs, batch 100. Reproduces the measured 48% write-op reduction.
 *  - high-frequency: 90% checklist/macros snapshots / 10% append-only logs
 *    over 20 users, default batch 1000. Models slider/toggle-heavy usage
 *    where the same user state is rewritten many times before anyone reads
 *    it. Trade-off: a bigger batch/window delays MongoDB visibility of the
 *    latest snapshot (reads are eventually consistent) in exchange for
 *    fewer writes; the stream itself remains the durable record meanwhile.
 *  - all: runs both and reports each profile separately.
 *
 * Two different reductions are reported and must not be conflated:
 *  - write-op reduction: individual update operations inside bulkWrite.
 *  - round-trip reduction: MongoDB write commands (direct = 1/event,
 *    batched = 1 bulkWrite call per collection per batch).
 * Writes results/write-benchmark-latest.json (repo root).
 *
 * Workload (documented so the number is reproducible): 60% state snapshots
 * (routine.updated / macros.updated, repeated for a small user pool — the
 * coalescable kind) + 40% metric.created append-only logs (never coalesced
 * away). Change the mix and the reduction changes; quote both together.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { coalesceBatch, createMongoBatchApplier } from '../streams.js';

export const PROFILES = {
  mixed: {
    snapshotShare: 0.6, users: 20, defaultBatchSize: 100,
    workload: '60% routine/macros state snapshots over 20 users (coalescable), 40% metric.created append-only logs',
    tradeOff: 'Batch 100 keeps snapshot visibility lag small; append-only logs cap op reduction.',
  },
  'high-frequency': {
    snapshotShare: 0.9, users: 20, defaultBatchSize: 1000,
    workload: '90% routine/macros state snapshots over 20 users (checklist toggles + macro slider updates, coalescable), 10% metric.created append-only logs',
    tradeOff: 'Larger batch (default 1000) coalesces repeated snapshots but delays MongoDB visibility of latest state; stream remains durable, reads eventually consistent. Match STREAM_BATCH_SIZE/STREAM_BATCH_WINDOW_MS in consumer to reproduce in production path.',
  },
};

export function generateWorkload(n = 1000, { users = 20, snapshotShare = 0.6 } = {}) {
  const events = [];
  for (let i = 0; i < n; i += 1) {
    // Deterministic 24-hex ids so --live runs cast cleanly to ObjectId fields.
    const userId = String((i % users) + 1).padStart(24, '0');
    if (i % 10 < snapshotShare * 10) {
      // Alternate routine/macros snapshots for the same small user pool.
      if (i % 2 === 0) {
        events.push({
          eventId: `bench-${i}`, type: 'routine.updated',
          payload: { userId, date: '2026-12-24', items: [], progressPercent: i % 100 },
        });
      } else {
        events.push({
          eventId: `bench-${i}`, type: 'macros.updated',
          payload: { userId, macroConsumed: { protein: i % 200 } },
        });
      }
    } else {
      events.push({
        eventId: `bench-${i}`, type: 'metric.created',
        payload: { clientId: userId, coachId: '0000000000000000000000aa', metricType: 'weight', value: 70, status: 'verified' },
      });
    }
  }
  return events;
}

/** Fake models: count bulkWrite ops exactly as the real applier issues them. */
export function fakeModels() {
  const make = () => ({
    bulkWrite: async (ops) => ({ ok: 1, n: ops.length }),
  });
  return { ClientMetric: make(), DailyRoutine: make(), User: make() };
}

/** Wrap models so every bulkWrite call (one MongoDB write command /
 * round-trip) is counted, in fake and live modes alike. */
export function countingModels(models, counter = { bulkWriteCalls: 0, byModel: {} }) {
  const wrapped = {};
  for (const [name, model] of Object.entries(models)) {
    wrapped[name] = {
      bulkWrite: async (...args) => {
        counter.bulkWriteCalls += 1;
        counter.byModel[name] = (counter.byModel[name] || 0) + 1;
        return model.bulkWrite(...args);
      },
    };
  }
  return { models: wrapped, counter };
}

export async function runBenchmark({ events, batchSize = 100, models = fakeModels() }) {
  const { models: counted, counter } = countingModels(models);
  const applyBatch = createMongoBatchApplier(counted);
  // Direct path: one MongoDB write operation per event, no batching.
  const directWriteOps = events.length;
  let batchedWriteOps = 0;
  let coalesced = 0;
  for (let i = 0; i < events.length; i += batchSize) {
    const slice = events.slice(i, i + batchSize);
    const { events: kept, coalesced: dropped } = coalesceBatch(slice);
    coalesced += dropped;
    batchedWriteOps += await applyBatch(kept);
  }
  return {
    events: events.length,
    batchSize,
    directWriteOps,
    batchedWriteOps,
    coalesced,
    reductionPercent: events.length
      ? Math.round((1 - batchedWriteOps / directWriteOps) * 1000) / 10
      : 0,
    // Round-trips: direct path issues one write command per event;
    // batched path issues one bulkWrite command per collection per batch.
    directWriteCommands: events.length,
    bulkWriteCommands: counter.bulkWriteCalls,
    bulkWriteCommandsByModel: counter.byModel,
    roundTripReductionPercent: events.length
      ? Math.round((1 - counter.bulkWriteCalls / events.length) * 1000) / 10
      : 0,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const argInt = (name, fallback) => {
    const i = args.indexOf(name);
    const v = i >= 0 ? parseInt(args[i + 1], 10) : NaN;
    return Number.isFinite(v) && v > 0 ? v : fallback;
  };
  const n = argInt('--events', 1000);
  const batchSizeArg = argInt('--batch-size', 0);
  const live = args.includes('--live');
  const pi = args.indexOf('--profile');
  const profileArg = pi >= 0 ? args[pi + 1] : 'mixed';
  if (![...Object.keys(PROFILES), 'all'].includes(profileArg)) {
    console.error(`--profile must be mixed|high-frequency|all, got: ${profileArg}`);
    process.exit(2);
  }
  const profileNames = profileArg === 'all' ? Object.keys(PROFILES) : [profileArg];

  let models = fakeModels();
  let mongoose = null;
  if (live) {
    // Real sink, same counting. Bench ids are deterministic ObjectId-shaped
    // hex; metric docs are tagged by eventId prefix and deleted afterwards.
    // Routine/macros upserts touch throwaway bench users — use a throwaway DB.
    mongoose = (await import('mongoose')).default;
    const { ClientMetric, DailyRoutine, User } = await import('../models.js');
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/gpluspro_fitness');
    models = { ClientMetric, DailyRoutine, User };
  }

  try {
    const profiles = [];
    for (const name of profileNames) {
      const prof = PROFILES[name];
      const events = generateWorkload(n, { users: prof.users, snapshotShare: prof.snapshotShare });
      const result = await runBenchmark({
        events, batchSize: batchSizeArg || prof.defaultBatchSize, models,
      });
      profiles.push({
        profile: name, workload: prof.workload, tradeOff: prof.tradeOff, ...result,
      });
    }
    const first = profiles[0];
    const summary = {
      test: 'write-benchmark',
      ranAt: new Date().toISOString(),
      mode: live ? 'live-mongo' : 'fake-models (counting only)',
      // Top-level fields mirror the first profile for backward compatibility.
      profile: first.profile,
      workload: first.workload,
      tradeOff: first.tradeOff,
      ...Object.fromEntries(Object.entries(first).filter(([k]) => !['profile', 'workload', 'tradeOff'].includes(k))),
      profiles,
      note: 'Quote reductionPercent only together with profile workload and batch size. roundTripReductionPercent counts MongoDB write commands, not individual ops.',
    };
    const resultsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'results');
    mkdirSync(resultsDir, { recursive: true });
    writeFileSync(path.join(resultsDir, 'write-benchmark-latest.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    if (live && mongoose) {
      const { ClientMetric, DailyRoutine, User } = await import('../models.js');
      await ClientMetric.deleteMany({ eventId: /^bench-/ });
      const benchIds = Array.from({ length: 20 }, (_, i) => String(i + 1).padStart(24, '0'));
      await DailyRoutine.deleteMany({ userId: { $in: benchIds } });
      await User.deleteMany({ _id: { $in: benchIds } });
      await mongoose.disconnect();
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
