# G+PRO Architecture

Design deep dive for the G+PRO Fitness Platform. The README covers what the
system does and how to run it; this document covers how it works, why it is
shaped this way, where it can fail, and how to explain it in two minutes.

## Components

Three backend processes share one codebase (`backend/`) and communicate only
through Redis and MongoDB. No process calls another directly.

| Component | File | Responsibility | State |
|---|---|---|---|
| Core service | `core-service.js` | REST API, OTP auth, JWT, authorization (roles, coach assignment, log verification), rate limiting, publishing write events, reads | Stateless |
| Gateway service | `gateway-service.js` | Socket.io connections, per-user rooms, routine/macro sync, coach alarm fan-out | Connection state only; cross-instance via Redis adapter |
| Consumer service | `consumer-service.js` + `streams.js` | Redis Streams consumer group: batch, coalesce, `bulkWrite` upserts, ACK, reclaim, DLQ | Stream position in Redis (consumer group) |
| Redis | — | Cache (routine reads, OTP sessions), Pub/Sub (Socket.io adapter, alarms), Streams (durable write pipeline), rate-limit buckets | AOF persistence in compose |
| MongoDB | `models.js` | Users, daily routines, coach–client assignments, client metrics | Source of truth for reads |
| Frontend | `frontend/src/` | React SPA: user/coach dashboards, checklist, macro chart | JWT in browser storage |
| Prometheus + Grafana | `monitoring/` | Scrape `/metrics` on all three services; provisioned G+PRO Overview dashboard | — |

Why split core and gateway? REST traffic is short-lived and CPU-light;
WebSocket connections are long-lived and memory-holding. Splitting lets each
scale on its own axis (request rate vs connection count) and keeps a socket
storm from starving API latency. Why a separate consumer? Durable writes
need batching, retry and crash recovery semantics that do not belong in the
request path.

## Request flows

### Auth (email OTP)

```
POST /api/auth/send-otp   → auth rate limit (fail-closed)
                          → OTP session stored in Redis with TTL
                          → email via Nodemailer (console fallback locally)
POST /api/auth/verify-otp → check OTP in Redis, delete session
                          → upsert user; role = coach only if
                            coachInviteCode matches COACH_INVITE_CODE
                          → return JWT
```

Registration always creates a `user`. Coach is never inferred from the
identifier. An admin can later promote/demote via `POST /api/admin/set-role`
(`x-admin-secret` header; endpoint disabled unless `ADMIN_SECRET` is set).
Legacy accounts that self-assigned coach under the old scheme are demoted
through the same endpoint.

### Read (e.g. daily routine, metrics chart)

```
GET /api/user/routine/:date → JWT auth → API rate limit
                            → Redis cache lookup (routine:{userId}:{date})
                            → miss: MongoDB query, populate cache
GET /api/user/metrics       → verified logs only by default
                              (?includePending=true for owner's preview)
```

Charts aggregate **verified** logs only, so a client cannot inflate their
own numbers before coach review. Legacy rows without a status still count as
verified so pre-existing history does not vanish.

### Write (metric log, routine, macros) — the Streams pipeline

```
POST /api/user/metrics  (or coach metrics / PATCH routine / PATCH macros)
  → JWT auth → API rate limit → authorization
      (coach writes require an active CoachClient assignment)
  → determine initial status: user log = pending, coach log = verified
  → XADD gpluspro:metric-events  {eventId, type, payload}
      eventId = client Idempotency-Key header, else generated UUID
  → 202 {queued, eventId, ...}        (503 if Redis unavailable)

consumer-service (group gpluspro-consumers):
  → XREADGROUP, batch up to STREAM_BATCH_SIZE / STREAM_BATCH_WINDOW_MS
  → coalesce routine/macro snapshots: latest per user/date wins
    metric logs are append-only and never coalesced away
  → one bulkWrite per collection (upserts)
  → XACK only after the write succeeds
```

Reads may lag briefly after a `202` (eventual consistency). That is the
explicit trade for durability + write reduction; the stream, not the
response, is the durable record.

### Notification (coach → client)

```
POST /api/coach/notify (assigned clients only)
  → publish to Redis Pub/Sub channel with timestamp
  → every gateway instance subscribed receives it
  → gateway emits to the target user's room (user:{userId})
  → notification latency histogram records publish→emit time
```

Socket path: a coach socket emitting `coach:notify` publishes to
`gpluspro:alarms`; gateways broadcast `alarm:trigger`. Routine/macro sync
uses the same room mechanism (`routine:update` → `routine:sync` to the
user's other devices). The Socket.io Redis adapter makes rooms work across
gateway replicas.

## Data model

| Collection | Key fields | Notes |
|---|---|---|
| `User` | email, role (`user`/`coach`), profile, macros | Indexes on email+role, role+updatedAt |
| `DailyRoutine` | userId, date, checklist items | Unique `(userId, date)` — snapshot upserts target this key |
| `CoachClient` | coachId, clientId, status (`invited`/`active`/`ended`) | Unique `(coachId, clientId)`; re-invite after `ended` reuses the document |
| `ClientMetric` | clientId, coachId, type, value, status (`pending`/`verified`/`rejected`), submittedBy, verifiedBy/At, rejectionReason, `eventId` | Unique **sparse** `eventId` index — the idempotency anchor |

Log lifecycle: `pending → verified | rejected`. Decided logs are terminal;
re-deciding returns `409`. Coach-entered logs start `verified` because the
coach is the verifier.

## Idempotency, recovery, DLQ

Delivery is **at-least-once**; correctness comes from making reprocessing
harmless:

1. **ACK after write.** The consumer ACKs a stream entry only after its
   `bulkWrite` succeeds. Crash before ACK → entry stays pending → redelivery.
2. **Idempotent apply.** Metric inserts upsert on the unique sparse
   `eventId` with `$setOnInsert`: a redelivered event matches the existing
   document and changes nothing. Snapshot events upsert on `(userId, date)`,
   so replaying an older snapshot within a batch is superseded by coalescing
   (latest wins) before writing.
3. **Client retries.** `Idempotency-Key` becomes the `eventId`, so an HTTP
   retry after a timeout publishes the same event identity.
4. **Reclaim.** Entries idle longer than `STREAM_RECLAIM_IDLE_MS`
   (default 30 s) are taken over from crashed consumers with `XAUTOCLAIM`,
   using delivery counts from `XPENDING`.
5. **Dead-letter.** Entries exceeding `STREAM_MAX_DELIVERIES` (default 5),
   and unparseable poison entries, are copied to
   `gpluspro:metric-events:dlq` with the failure reason and original entry,
   then ACKed so one bad event cannot block the group.
6. **Graceful shutdown.** On SIGTERM/SIGINT the consumer stops reading;
   unACKed entries remain pending for reclaim by the next instance.

Verified by `backend/scripts/crash-test.js`: 200 events + 10 exact
duplicates, consumer SIGKILLed 10 times mid-processing with restarts,
asserts exactly 200 documents / 200 unique `eventId`s (0 lost, 0
duplicates). Runs locally and in the GitHub Actions live-verification
workflow.

## Rate limiting

Redis token buckets, refilled atomically with a Lua script on the existing
ioredis client (`backend/rate-limit.js`). Responses carry
`X-RateLimit-Limit`/`X-RateLimit-Remaining`; excess requests get `429` with
`Retry-After`.

| Scope | Default | Key | On Redis failure | Why |
|---|---|---|---|---|
| Auth/OTP | 5 burst / 5 min | IP + identifier | **Fail-closed** (503) | OTP bombing protection must not disappear when Redis hiccups; keying by identifier stops rotating-IP attacks on one account |
| General API | 120 burst / 1 min | User id, else IP | **Fail-open** (logged) | Availability of normal traffic beats strict limiting during a Redis outage |

Limits are env-tunable (`RATE_LIMIT_*`); load tests raise the API capacity
explicitly rather than bypassing the limiter in code. `trust proxy` is set
so client IPs are correct behind a platform proxy.

## Scaling

- **Core:** stateless; add replicas behind a load balancer. Bottleneck
  becomes MongoDB/Redis, both shared.
- **Gateway:** add replicas; the Socket.io Redis adapter propagates room
  emits across instances, and alarm Pub/Sub reaches every gateway.
  `docker-compose.scale.yml` demonstrates `--scale gateway=3` (host port
  removed; generators connect internally). Measured: 8,000 concurrent
  connections sustained 30 s on **one** gateway (4 generator containers,
  0 disconnects, connect p95 19 ms, local Docker).
- **Consumer:** add instances to the same consumer group; Redis distributes
  entries, `XAUTOCLAIM` covers crashes. Ordering guarantee is per-batch
  coalescing, not global — acceptable because snapshots are last-writer-wins
  per user/date and logs are append-only.
- **Redis:** single instance locally (AOF on). Production path is a managed
  Redis with TLS (`rediss://`); Streams, Pub/Sub, cache and buckets can be
  split onto separate instances if one role saturates.
- **MongoDB:** indexes cover the hot paths (routine by user+date, metrics by
  client, assignments by coach/client). Write load is reduced before it
  reaches MongoDB by consumer batching/coalescing.

Load-generation caveat worth knowing: one Windows client caps at ~1,991
connections to a single destination (ephemeral ports). That ceiling is the
*client*, not the gateway — hence multi-container generators with separate
source IPs (`docker-compose.load.yml`, results merged exactly from raw
latency samples by `load/aggregate-socket-results.js`).

## Failure modes

| Failure | Behaviour | User-visible effect |
|---|---|---|
| Consumer crashes mid-batch | Entries stay pending; reclaimed after idle timeout; idempotent upserts absorb redelivery | Brief write lag; no loss, no duplicates |
| Core crashes | Stateless; restart / replica takes over | In-flight requests fail; retries safe via `Idempotency-Key` |
| Gateway crashes | Clients reconnect (Socket.io), possibly to another replica; rooms rebuilt from JWT | Brief real-time disconnect |
| Redis unavailable at publish | API returns `503`, nothing buffered in memory | Writes rejected honestly; client can retry |
| Redis unavailable for rate limiting | Auth fail-closed, API fail-open | OTP paused; normal API continues |
| Redis unavailable for cache | Reads fall through to MongoDB | Higher read latency |
| MongoDB unavailable | Consumer writes fail → no ACK → entries retry, then DLQ after max deliveries | Writes queue in stream; reads error |
| Poison event in stream | Moved to DLQ with reason, original ACKed | No head-of-line blocking |
| Duplicate delivery / client retry | Same `eventId` upserts to one document | None |
| Coach accesses unassigned client | `403` from assignment middleware | None (by design) |
| Re-deciding a verified/rejected log | `409` | None (terminal state) |

## Observability

`backend/metrics.js` provides a shared prom-client registry per service
(service label + default Node/process metrics):

- HTTP duration histogram + request counter, labelled by method, Express
  **route pattern** and status — raw URLs are never labels, so cardinality
  stays bounded.
- Cache hit/miss counters; rate-limit rejections by scope.
- Stream publish/consume/ack/dlq/reclaim counters by event type; pending
  gauge refreshed on scrape from `XPENDING` (consumer lag).
- Socket connections gauge per gateway; notification latency histogram
  (publish timestamp → emit).
- `/metrics` on core `:4000`, gateway `:4001`, consumer `:9100` —
  internal-only, scraped by Prometheus; Grafana dashboard provisioned from
  `monitoring/grafana/` (API percentiles, error rate, sockets, stream lag,
  cache hit ratio, event-loop lag, memory).

## Trade-offs

- **Eventual consistency vs durability.** Writes return `202` after the
  stream append, not after MongoDB. A read immediately after may not see
  the write. In exchange, no accepted write is lost in a crash — the exact
  failure the old in-memory buffer had.
- **Batch size vs latency vs write reduction.** Bigger batches coalesce
  more snapshots: mixed workload at batch 100 → 48% fewer write ops / 97%
  fewer round-trips; high-frequency workload at batch 1000 → 88.2% / 99.7%.
  The cost is visibility lag. Append-only logs cap the ceiling: with 40%
  logs, op reduction cannot exceed ~58% no matter the batch — which is why
  both numbers are always quoted with their workload.
- **Write ops vs round-trips.** Coalescing reduces individual updates;
  `bulkWrite` reduces commands. They are different quantities and are
  reported separately, never substituted for each other.
- **Fail-open vs fail-closed.** Chosen per scope by blast radius (above),
  not globally.
- **At-least-once + idempotency vs exactly-once.** Exactly-once across
  Redis, MongoDB and HTTP retries would need distributed transactions;
  unique-key upserts get the same visible outcome with far less machinery.
- **Assignment checks on every coach request** cost one indexed lookup;
  they buy a hard authorization boundary instead of trusting the UI.
- **Single Redis for four roles** (cache, Pub/Sub, Streams, buckets) keeps
  local/ops simple; the roles are separable later because access goes
  through distinct key/channel/stream namespaces.

## Interview walkthrough (2 minutes)

1. **Problem (15 s):** "G+PRO is a coach–client fitness platform. The
   interesting part is not CRUD — it's that fitness writes are bursty
   (checklist toggles, macro sliders) and must not be lost or duplicated,
   while coaches must only ever see their assigned clients."
2. **Shape (30 s):** "Three processes: a REST core for auth and
   authorization, a Socket.io gateway for real-time sync and notifications,
   and a consumer that owns durable writes. They share only Redis and
   MongoDB, so each scales independently — gateway by connections, core by
   requests, consumer by write throughput."
3. **Write path (40 s):** "Writes don't touch MongoDB in the request. Core
   appends an event to a Redis Stream and returns 202. The consumer batches,
   coalesces state snapshots to the latest per user per day — but never
   drops append-only metric logs — then bulk-writes and ACKs only after
   success. A unique eventId index makes redelivery harmless, XAUTOCLAIM
   recovers crashed consumers, and poison events go to a dead-letter
   stream. The crash test kills the consumer 10 times over 200 events plus
   duplicates: zero lost, zero duplicated."
4. **Numbers with conditions (20 s):** "Measured locally, single instances:
   8,000 WebSocket connections on one gateway, API p95 59 ms at 100 k6
   users, notification p95 88 ms, and write reduction of 48% on a mixed
   workload or 88% on a high-frequency one — the difference is workload mix
   and batch size, which is exactly the trade-off."
5. **Honest edges (15 s):** "Reads are eventually consistent after a write.
   The live frontend is up but the backend redeploy with rotated secrets is
   pending, and coach invite/review UI screens are next — the APIs exist.
   I'd rather show you the scripts that produced every number than ask you
   to trust them."
