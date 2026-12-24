// Phase 3 unit tests: Streams publish/consume semantics with fakes.
// Live crash behaviour is proven by scripts/crash-test.js against compose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEvent, publishEvent, parseStreamEntry, coalesceBatch,
  createConsumer, createMongoBatchApplier, selectReclaimable, shouldDeadLetter,
} from '../streams.js';

const quiet = { log() {}, warn() {}, error() {} };
const entry = (id, event) => [id, [
  'eventId', event.eventId, 'type', event.type,
  'payload', JSON.stringify(event.payload), 'createdAt', event.createdAt,
]];
const metric = (eventId, extra = {}) => buildEvent({
  type: 'metric.created', eventId,
  payload: { clientId: 'c1', metricType: 'weight', value: 70, status: 'pending', ...extra },
});

function fakeRedis() {
  const calls = { xadd: [], xack: [], xgroup: [] };
  return {
    calls,
    async xadd(stream, _id, ...fields) { calls.xadd.push({ stream, fields }); return '1-0'; },
    async xack(stream, group, ...ids) { calls.xack.push({ stream, group, ids }); return ids.length; },
    async xgroup(...a) { calls.xgroup.push(a); return 'OK'; },
  };
}

test('publish builds XADD fields and reuses client idempotency key as eventId', async () => {
  const redis = fakeRedis();
  const ev = await publishEvent(redis, {
    stream: 's', type: 'metric.created',
    payload: { clientId: 'c1' }, idempotencyKey: 'client-key-123',
  });
  assert.equal(ev.eventId, 'client-key-123');
  const fields = Object.fromEntries(
    Array.from({ length: redis.calls.xadd[0].fields.length / 2 },
      (_, i) => [redis.calls.xadd[0].fields[2 * i], redis.calls.xadd[0].fields[2 * i + 1]]),
  );
  assert.equal(fields.eventId, 'client-key-123');
  assert.equal(fields.type, 'metric.created');
  assert.deepEqual(JSON.parse(fields.payload), { clientId: 'c1' });
  assert.ok(fields.createdAt);
  // No key -> generated uuid, distinct per event.
  assert.notEqual(buildEvent({ type: 'x', payload: {} }).eventId,
    buildEvent({ type: 'x', payload: {} }).eventId);
});

test('parseStreamEntry rejects poison payloads', () => {
  assert.throws(() => parseStreamEntry(['1-0', ['eventId', 'e', 'type', 't', 'payload', '{bad']]), /poison/);
  assert.throws(() => parseStreamEntry(['1-0', ['type', 't']]), /poison/);
});

test('consumer ACKs only after successful write; no ACK on DB failure', async () => {
  const redis = fakeRedis();
  let fail = true;
  const consumer = createConsumer({
    redis, logger: quiet,
    applyBatch: async () => { if (fail) throw new Error('mongo down'); return 1; },
  });
  const raw = [entry('1-0', metric('e1'))];
  const failed = await consumer.processEntries(raw);
  assert.equal(failed.failed, true);
  assert.equal(redis.calls.xack.length, 0, 'must not ACK when write failed');

  fail = false;
  const ok = await consumer.processEntries(raw);
  assert.equal(ok.processed, 1);
  assert.deepEqual(redis.calls.xack[0].ids, ['1-0']);
});

test('duplicate eventId delivery produces one document (upsert by eventId)', async () => {
  const docs = new Map();
  const fakeModel = {
    async bulkWrite(ops) {
      for (const op of ops) {
        const { filter, update } = op.updateOne;
        if (!docs.has(filter.eventId)) docs.set(filter.eventId, update.$setOnInsert);
      }
    },
  };
  const apply = createMongoBatchApplier({
    ClientMetric: fakeModel, DailyRoutine: fakeModel, User: fakeModel,
  });
  const ev = { ...metric('dup-1'), id: '1-0' };
  await apply([ev]);
  await apply([{ ...ev, id: '2-0' }]); // redelivery after crash-before-ACK
  assert.equal(docs.size, 1);
});

test('entries exceeding max deliveries move to DLQ and are ACKed', async () => {
  const redis = fakeRedis();
  const consumer = createConsumer({
    redis, logger: quiet, config: { maxDeliveries: 5 },
    applyBatch: async () => { throw new Error('always fails'); },
  });
  const raw = [entry('9-0', metric('poison-ish'))];
  const res = await consumer.processEntries(raw, { deliveryCounts: new Map([['9-0', 5]]) });
  assert.equal(res.deadLettered, 1);
  assert.equal(redis.calls.xadd[0].stream, 'gpluspro:metric-events:dlq');
  assert.deepEqual(redis.calls.xack[0].ids, ['9-0']);
  assert.equal(shouldDeadLetter(4, 5), false);
  assert.equal(shouldDeadLetter(5, 5), true);
});

test('poison entry goes straight to DLQ without blocking the batch', async () => {
  const redis = fakeRedis();
  const consumer = createConsumer({
    redis, logger: quiet, applyBatch: async (events) => events.length,
  });
  const res = await consumer.processEntries([
    ['1-0', ['eventId', 'x', 'type', 'metric.created', 'payload', '{nope']],
    entry('2-0', metric('good-1')),
  ]);
  assert.equal(res.processed, 1);
  assert.equal(consumer.getStats().deadLettered, 1);
});

test('batch coalescing: state snapshots collapse, metric logs survive', () => {
  const events = [
    ...Array.from({ length: 10 }, (_, i) => buildEvent({
      type: 'routine.updated', eventId: `r${i}`,
      payload: { userId: 'u1', date: '2026-12-24', items: [], progressPercent: i * 10 },
    })),
    ...Array.from({ length: 10 }, (_, i) => buildEvent({
      type: 'macros.updated', eventId: `m${i}`,
      payload: { userId: 'u1', macroConsumed: { calories: i * 100 } },
    })),
    metric('log-1'), metric('log-2'), metric('log-1'), // exact duplicate collapses
  ];
  const { events: out, coalesced } = coalesceBatch(events);
  assert.equal(out.length, 4); // latest routine + latest macros + 2 logs
  assert.equal(coalesced, 19);
  const routine = out.find((e) => e.type === 'routine.updated');
  assert.equal(routine.payload.progressPercent, 90, 'latest snapshot wins');
  // Synthetic write-reduction on THIS workload only (Phase 4 measures real):
  const reduction = 1 - out.length / events.length;
  assert.ok(reduction > 0.8, `synthetic reduction ${reduction}`);
});

test('reclaim selection picks idle entries from other consumers only', () => {
  const pending = [
    { id: '1-0', consumer: 'dead-1', idleMs: 60000, deliveryCount: 2 },
    { id: '2-0', consumer: 'alive-1', idleMs: 60000, deliveryCount: 1 },
    { id: '3-0', consumer: 'dead-1', idleMs: 1000, deliveryCount: 1 },
  ];
  const picked = selectReclaimable(pending, { idleThresholdMs: 30000, currentConsumer: 'alive-1' });
  assert.deepEqual(picked.map((p) => p.id), ['1-0']);
});

test('ensureGroup tolerates BUSYGROUP (restart/scale-out safe)', async () => {
  const redis = fakeRedis();
  redis.xgroup = async () => { throw new Error('BUSYGROUP Consumer Group name already exists'); };
  const consumer = createConsumer({ redis, logger: quiet, applyBatch: async () => 0 });
  await consumer.ensureGroup();
});
