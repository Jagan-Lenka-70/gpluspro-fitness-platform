/**
 * Redis Streams write pipeline (Phase 3).
 *
 * Why Streams instead of the old in-memory buffer: the buffer lost writes
 * on crash. A stream entry survives process death (Redis AOF in compose),
 * consumer groups give at-least-once delivery, and we ACK only AFTER the
 * MongoDB write succeeds. At-least-once means duplicates WILL happen
 * (crash after write, before ACK), so every event carries an eventId
 * idempotency key and MongoDB upserts on a unique eventId index —
 * redelivery converges to exactly one document.
 *
 * Event types:
 *  - metric.created   append-only log; upsert by eventId (never coalesced
 *                     away except exact eventId duplicates)
 *  - routine.updated  state snapshot per user+date; coalescable in a batch
 *  - macros.updated   state snapshot per user; coalescable in a batch
 * Coalescing state snapshots is where write reduction comes from; metric
 * logs are history and must not be dropped. Phase 4 measures events vs
 * MongoDB write operations with the counters exposed here.
 */
import { randomUUID } from 'node:crypto';

export const STREAM_DEFAULTS = {
  stream: 'gpluspro:metric-events',
  dlqStream: 'gpluspro:metric-events:dlq',
  group: 'gpluspro-consumers',
  batchSize: 100,
  batchWindowMs: 200,
  blockMs: 2000,
  reclaimIdleMs: 30000,
  maxDeliveries: 5,
};

export function streamConfigFromEnv(env = process.env) {
  const int = (name, fallback) => {
    const v = parseInt(env[name] || '', 10);
    return Number.isFinite(v) && v > 0 ? v : fallback;
  };
  return {
    stream: env.STREAM_NAME || STREAM_DEFAULTS.stream,
    dlqStream: env.STREAM_DLQ_NAME || STREAM_DEFAULTS.dlqStream,
    group: env.STREAM_GROUP || STREAM_DEFAULTS.group,
    batchSize: int('STREAM_BATCH_SIZE', STREAM_DEFAULTS.batchSize),
    batchWindowMs: int('STREAM_BATCH_WINDOW_MS', STREAM_DEFAULTS.batchWindowMs),
    blockMs: int('STREAM_BLOCK_MS', STREAM_DEFAULTS.blockMs),
    reclaimIdleMs: int('STREAM_RECLAIM_IDLE_MS', STREAM_DEFAULTS.reclaimIdleMs),
    maxDeliveries: int('STREAM_MAX_DELIVERIES', STREAM_DEFAULTS.maxDeliveries),
  };
}

/**
 * Build an event. A client-supplied Idempotency-Key becomes the eventId so
 * a retried HTTP request publishes the same logical event and the consumer
 * upsert deduplicates it. Without one, a fresh uuid is generated.
 */
export function buildEvent({ type, payload, idempotencyKey, eventId, now = () => new Date() }) {
  if (!type) throw new Error('event type required');
  return {
    eventId: eventId || idempotencyKey || randomUUID(),
    type,
    payload,
    createdAt: now().toISOString(),
  };
}

export function serializeEvent(event) {
  return [
    'eventId', event.eventId,
    'type', event.type,
    'payload', JSON.stringify(event.payload ?? {}),
    'createdAt', event.createdAt,
  ];
}

/** Parse one XREADGROUP/XAUTOCLAIM entry: [id, [field, value, ...]]. Throws on poison. */
export function parseStreamEntry(entry) {
  const [id, fields] = entry || [];
  if (!id || !Array.isArray(fields)) throw new Error('malformed stream entry');
  const map = {};
  for (let i = 0; i < fields.length; i += 2) map[fields[i]] = fields[i + 1];
  if (!map.eventId || !map.type || map.payload === undefined) {
    throw new Error(`poison entry ${id}: missing eventId/type/payload`);
  }
  let payload;
  try {
    payload = JSON.parse(map.payload);
  } catch {
    throw new Error(`poison entry ${id}: payload is not JSON`);
  }
  return { id, eventId: map.eventId, type: map.type, payload, createdAt: map.createdAt };
}

/** Publish one event. Throws if Redis is unavailable — callers return 503. */
export async function publishEvent(redis, { stream = STREAM_DEFAULTS.stream, ...eventInput }) {
  const event = buildEvent(eventInput);
  const streamId = await redis.xadd(stream, '*', ...serializeEvent(event));
  return { ...event, streamId };
}

/**
 * Coalesce a batch: exact eventId duplicates collapse (idempotent
 * redelivery within one batch); routine/macros snapshots keep only the
 * latest per user(+date). Metric logs are append-only and all survive.
 * Returns { events, coalesced } where coalesced counts dropped entries.
 */
export function coalesceBatch(events) {
  const byEventId = new Map();
  const stateByKey = new Map();
  const out = [];
  let coalesced = 0;
  for (const event of events) {
    if (byEventId.has(event.eventId)) { coalesced += 1; continue; }
    byEventId.set(event.eventId, event);
    let stateKey = null;
    if (event.type === 'routine.updated') stateKey = `routine:${event.payload.userId}:${event.payload.date}`;
    if (event.type === 'macros.updated') stateKey = `macros:${event.payload.userId}`;
    if (stateKey) {
      const prev = stateByKey.get(stateKey);
      if (prev) {
        out.splice(out.indexOf(prev), 1);
        coalesced += 1;
      }
      stateByKey.set(stateKey, event);
    }
    out.push(event);
  }
  return { events: out, coalesced };
}

export function shouldDeadLetter(deliveryCount, maxDeliveries) {
  return deliveryCount >= maxDeliveries;
}

/**
 * Pure reclaim selection over XPENDING-shaped rows:
 * { id, consumer, idleMs, deliveryCount }. XAUTOCLAIM does this server-side
 * in production; this mirrors the rule for tests/fallback paths.
 */
export function selectReclaimable(pending, { idleThresholdMs, currentConsumer }) {
  return pending.filter(
    (p) => p.idleMs >= idleThresholdMs && p.consumer !== currentConsumer,
  );
}

/**
 * MongoDB batch applier. One bulkWrite per collection; returns the number
 * of write operations issued (for the Phase 4 write-reduction benchmark:
 * reduction = 1 - writeOps/eventsReceived on the same workload).
 * Metric upsert uses $setOnInsert keyed by eventId: first delivery wins,
 * redelivery is a no-op match — that is the idempotency guarantee.
 */
export function createMongoBatchApplier({ ClientMetric, DailyRoutine, User }) {
  return async function applyBatch(events) {
    const metricOps = [];
    const routineOps = [];
    const macroOps = [];
    const now = new Date();
    for (const event of events) {
      const p = event.payload;
      if (event.type === 'metric.created') {
        metricOps.push({
          updateOne: {
            filter: { eventId: event.eventId },
            // No updatedAt here: Mongoose timestamps add $set.updatedAt to
            // bulkWrite upserts, and $set + $setOnInsert on the same path
            // is a MongoDB conflict (caught by the live crash test).
            update: { $setOnInsert: { ...p, eventId: event.eventId, createdAt: now } },
            upsert: true,
          },
        });
      } else if (event.type === 'routine.updated') {
        routineOps.push({
          updateOne: {
            filter: { userId: p.userId, date: p.date },
            update: { $set: { items: p.items, progressPercent: p.progressPercent, updatedAt: now }, $setOnInsert: { createdAt: now } },
            upsert: true,
          },
        });
      } else if (event.type === 'macros.updated') {
        macroOps.push({
          updateOne: {
            filter: { _id: p.userId },
            update: { $set: { macroConsumed: p.macroConsumed, updatedAt: now } },
          },
        });
      } else {
        throw new Error(`unknown event type: ${event.type}`);
      }
    }
    let writeOps = 0;
    if (metricOps.length) { await ClientMetric.bulkWrite(metricOps, { ordered: false }); writeOps += metricOps.length; }
    if (routineOps.length) { await DailyRoutine.bulkWrite(routineOps, { ordered: false }); writeOps += routineOps.length; }
    if (macroOps.length) { await User.bulkWrite(macroOps, { ordered: false }); writeOps += macroOps.length; }
    return writeOps;
  };
}

/**
 * Consumer with injectable redis + applyBatch so delivery semantics are
 * unit-testable with fakes. ACK happens only after applyBatch resolves;
 * on failure entries stay pending for reclaim/redelivery, unless their
 * delivery count reached maxDeliveries, in which case they move to the
 * DLQ (with reason) and are ACKed so one poison event cannot block the group.
 */
export function createConsumer({
  redis,
  applyBatch,
  config = {},
  consumerName = `consumer-${process.pid}`,
  onEvent = null, // Phase 4: metrics hook (action, type, count)
  logger = console,
}) {
  const cfg = { ...STREAM_DEFAULTS, ...config };
  const stats = {
    eventsReceived: 0, writeOps: 0, coalesced: 0,
    acked: 0, deadLettered: 0, failedBatches: 0, reclaimed: 0,
  };
  let running = false;

  async function ensureGroup() {
    try {
      await redis.xgroup('CREATE', cfg.stream, cfg.group, '0', 'MKSTREAM');
      logger.log?.(`[consumer] group ${cfg.group} created on ${cfg.stream}`);
    } catch (err) {
      if (!String(err.message).includes('BUSYGROUP')) throw err;
    }
  }

  async function deadLetter(rawEntry, reason, deliveryCount) {
    await redis.xadd(cfg.dlqStream, '*',
      'originalId', String(rawEntry?.[0] ?? 'unknown'),
      'reason', String(reason),
      'deliveryCount', String(deliveryCount ?? ''),
      'deadLetteredAt', new Date().toISOString(),
      'raw', JSON.stringify(rawEntry ?? null));
    stats.deadLettered += 1;
    onEvent?.('dlq', 'unknown', 1);
  }

  async function ack(ids) {
    if (!ids.length) return;
    await redis.xack(cfg.stream, cfg.group, ...ids);
    stats.acked += ids.length;
    onEvent?.('ack', 'unknown', ids.length);
  }

  /**
   * Process raw entries. deliveryCounts: optional Map id->count (from
   * XPENDING for reclaimed entries; fresh deliveries count as 1).
   */
  async function processEntries(rawEntries, { deliveryCounts = new Map() } = {}) {
    if (!rawEntries?.length) return { processed: 0 };
    const parsed = [];
    const poisonIds = [];
    for (const raw of rawEntries) {
      try {
        parsed.push(parseStreamEntry(raw));
      } catch (err) {
        // Poison payloads can never succeed; DLQ + ACK immediately.
        await deadLetter(raw, err.message, deliveryCounts.get(raw?.[0]) ?? 1);
        poisonIds.push(raw[0]);
      }
    }
    await ack(poisonIds);
    if (!parsed.length) return { processed: 0, poisoned: poisonIds.length };

    stats.eventsReceived += parsed.length;
    for (const e of parsed) onEvent?.('consume', e.type, 1);
    const { events, coalesced } = coalesceBatch(parsed);
    stats.coalesced += coalesced;
    try {
      const writeOps = await applyBatch(events);
      stats.writeOps += writeOps;
    } catch (err) {
      stats.failedBatches += 1;
      logger.error?.(`[consumer] batch write failed, leaving unacked for redelivery: ${err.message}`);
      // Only entries that exhausted deliveries leave via DLQ; the rest stay
      // pending so reclaim can redeliver them to a healthy consumer.
      const dlqIds = [];
      for (const event of parsed) {
        const count = deliveryCounts.get(event.id) ?? 1;
        if (shouldDeadLetter(count, cfg.maxDeliveries)) {
          await deadLetter([event.id, serializeEvent(event)], `max deliveries: ${err.message}`, count);
          dlqIds.push(event.id);
        }
      }
      await ack(dlqIds);
      return { processed: 0, failed: true, deadLettered: dlqIds.length };
    }
    // ACK after successful write — including coalesced entries, whose
    // effect is subsumed by the surviving snapshot/duplicate.
    await ack(parsed.map((e) => e.id));
    for (const e of events) logger.log?.(`[consumer] applied eventId=${e.eventId} type=${e.type}`);
    return { processed: events.length, coalesced };
  }

  async function deliveryCountsFor(ids) {
    const counts = new Map();
    if (!ids.length || typeof redis.xpending !== 'function') return counts;
    try {
      // XPENDING key group start end count — extended form rows:
      // [id, consumer, idleMs, deliveryCount]
      const rows = await redis.xpending(cfg.stream, cfg.group, '-', '+', Math.max(ids.length * 4, 100));
      for (const [id, , , count] of rows || []) counts.set(id, Number(count));
    } catch (err) {
      logger.warn?.(`[consumer] XPENDING failed, assuming first delivery: ${err.message}`);
    }
    return counts;
  }

  /** Read one batch of new entries, waiting up to batchWindowMs to fill it. */
  async function pollOnce() {
    const collected = [];
    const deadline = Date.now() + cfg.batchWindowMs;
    while (collected.length < cfg.batchSize) {
      const remaining = Math.max(0, deadline - Date.now());
      const block = collected.length === 0 ? cfg.blockMs : remaining;
      if (collected.length > 0 && remaining === 0) break;
      const res = await redis.xreadgroup(
        'GROUP', cfg.group, consumerName,
        'COUNT', cfg.batchSize - collected.length,
        'BLOCK', block,
        'STREAMS', cfg.stream, '>',
      );
      const entries = res?.[0]?.[1] || [];
      if (!entries.length) break;
      collected.push(...entries);
    }
    return processEntries(collected);
  }

  /** Reclaim entries idle beyond threshold (crashed consumers) and process. */
  async function reclaimOnce() {
    if (typeof redis.xautoclaim !== 'function') return { processed: 0 };
    const res = await redis.xautoclaim(
      cfg.stream, cfg.group, consumerName, cfg.reclaimIdleMs, '0-0', 'COUNT', cfg.batchSize,
    );
    const entries = (res?.[1] || []).filter(Boolean);
    if (!entries.length) return { processed: 0 };
    stats.reclaimed += entries.length;
    onEvent?.('reclaim', 'unknown', entries.length);
    const counts = await deliveryCountsFor(entries.map((e) => e[0]));
    return processEntries(entries, { deliveryCounts: counts });
  }

  async function run() {
    await ensureGroup();
    running = true;
    logger.log?.(`[consumer] ${consumerName} consuming ${cfg.stream} group=${cfg.group}`);
    while (running) {
      try {
        await reclaimOnce();
        await pollOnce();
      } catch (err) {
        logger.error?.(`[consumer] loop error: ${err.message}`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  function stop() { running = false; }

  function getStats() {
    return {
      ...stats,
      writeReduction: stats.eventsReceived
        ? 1 - stats.writeOps / stats.eventsReceived
        : 0,
    };
  }

  return { ensureGroup, processEntries, pollOnce, reclaimOnce, run, stop, getStats, config: cfg };
}
