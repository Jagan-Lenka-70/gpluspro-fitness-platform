/**
 * Prometheus metrics (Phase 4), shared by core, gateway and consumer.
 *
 * Cardinality rule: labels must come from small bounded sets (method,
 * status, event type, cache name). The HTTP `route` label is the Express
 * route *pattern* (/api/user/routine/:date), never the raw URL — raw URLs
 * contain user ids and dates and would explode the time-series count.
 * Unmatched requests collapse to route="unmatched".
 *
 * /metrics is for the internal Prometheus scrape only; do not expose it
 * publicly in production (it reveals traffic shape and runtime internals).
 */
import client from 'prom-client';

const ID_LIKE = /^([0-9a-f]{8}-[0-9a-f-]{27,}|[0-9a-f]{24}|\d{4}-\d{2}-\d{2}|\d+)$/i;

/** Bound route-label cardinality even if a raw path slips through. */
export function normalizeRoute(path) {
  if (!path || typeof path !== 'string') return 'unmatched';
  const normalized = path
    .split('/')
    .map((seg) => (ID_LIKE.test(seg) ? ':param' : seg))
    .join('/');
  return normalized.length > 80 ? normalized.slice(0, 80) : normalized;
}

export function routeLabel(req) {
  // Express sets req.route.path to the matched pattern after routing.
  if (req.route?.path) return normalizeRoute(`${req.baseUrl || ''}${req.route.path}`);
  return 'unmatched';
}

export function createMetrics(service) {
  const registry = new client.Registry();
  registry.setDefaultLabels({ service });
  client.collectDefaultMetrics({ register: registry, prefix: 'gpluspro_' });

  const httpDuration = new client.Histogram({
    name: 'gpluspro_http_request_duration_seconds',
    help: 'HTTP request duration in seconds',
    labelNames: ['method', 'route', 'status'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.14, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  });
  const httpRequests = new client.Counter({
    name: 'gpluspro_http_requests_total',
    help: 'HTTP requests by method, route pattern and status',
    labelNames: ['method', 'route', 'status'],
    registers: [registry],
  });
  const cacheOps = new client.Counter({
    name: 'gpluspro_cache_operations_total',
    help: 'Redis cache lookups by cache name and hit/miss',
    labelNames: ['cache', 'result'],
    registers: [registry],
  });
  const rateLimitRejections = new client.Counter({
    name: 'gpluspro_rate_limit_rejections_total',
    help: 'Requests rejected by the Redis token-bucket rate limiter',
    labelNames: ['scope'],
    registers: [registry],
  });
  const streamEvents = new client.Counter({
    name: 'gpluspro_stream_events_total',
    help: 'Redis Streams events by action (publish/consume/ack/dlq/reclaim) and type',
    labelNames: ['action', 'type'],
    registers: [registry],
  });
  const streamPending = new client.Gauge({
    name: 'gpluspro_stream_pending_entries',
    help: 'Entries delivered to the consumer group but not yet ACKed (XPENDING)',
    registers: [registry],
  });
  const socketConnections = new client.Gauge({
    name: 'gpluspro_socket_connections',
    help: 'Currently connected Socket.io clients on this gateway node',
    registers: [registry],
  });
  const notificationLatency = new client.Histogram({
    name: 'gpluspro_notification_latency_seconds',
    help: 'Time from notification publish timestamp to gateway socket emit',
    labelNames: ['channel'],
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [registry],
  });

  /** Express middleware; records on response finish so status is final. */
  function httpMiddleware(req, res, next) {
    const end = httpDuration.startTimer();
    res.on('finish', () => {
      const labels = { method: req.method, route: routeLabel(req), status: String(res.statusCode) };
      end(labels);
      httpRequests.inc(labels);
    });
    next();
  }

  /** GET /metrics handler. beforeScrape may refresh gauges (e.g. XPENDING). */
  function metricsHandler(beforeScrape) {
    return async (_req, res) => {
      try { await beforeScrape?.(); } catch { /* stale gauge beats failed scrape */ }
      const body = await registry.metrics();
      if (typeof res.send === 'function') { // Express
        res.set('Content-Type', registry.contentType);
        res.send(body);
      } else { // raw node:http (consumer metrics server)
        res.setHeader('Content-Type', registry.contentType);
        res.end(body);
      }
    };
  }

  return {
    registry,
    httpMiddleware,
    metricsHandler,
    cacheHit: (cache) => cacheOps.inc({ cache, result: 'hit' }),
    cacheMiss: (cache) => cacheOps.inc({ cache, result: 'miss' }),
    rateLimitRejected: (scope) => rateLimitRejections.inc({ scope }),
    streamEvent: (action, type = 'unknown', count = 1) =>
      streamEvents.inc({ action, type: type || 'unknown' }, count),
    setStreamPending: (n) => streamPending.set(n),
    setSocketConnections: (n) => socketConnections.set(n),
    observeNotification: (channel, seconds) => {
      if (Number.isFinite(seconds) && seconds >= 0) notificationLatency.observe({ channel }, seconds);
    },
  };
}
