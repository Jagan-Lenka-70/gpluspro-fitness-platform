# G+PRO Fitness Platform

![CI](https://github.com/Jagan-Lenka-70/gpluspro-fitness-platform/actions/workflows/ci.yml/badge.svg)

Production-ready, horizontally scalable fitness platform with Cult.fit-inspired obsidian UI, real-time WebSocket gateway, Redis Streams write pipeline with idempotent consumer, and Prometheus/Grafana observability.

> **Security note:** `.env` files were previously committed to this repository.
> They have been removed from tracking, but any secret that was in them must be
> treated as exposed and rotated (JWT secret, database/Redis credentials,
> SMTP app password). Never commit real `.env` files; use `.env.example`.

## Architecture

```
┌─────────────┐     REST/JWT      ┌──────────────────┐
│  React SPA  │◄─────────────────►│  core-service    │
│  (Vite)     │                   │  :4000           │
└──────┬──────┘                   └────────┬─────────┘
       │                                   │ XADD events
       │ WebSocket                         ▼
┌─────────────┐     Redis Adapter  ┌──────────────────┐
│  gateway    │◄──────────────────►│  Redis           │
│  :4001      │     Pub/Sub        │  cache + Streams │
└─────────────┘                    └────────┬─────────┘
                                            │ XREADGROUP
                                            ▼
                                   ┌──────────────────┐
                                   │  consumer        │
                                   │  batch/coalesce  │
                                   └────────┬─────────┘
                                            │ bulkWrite
                                            ▼
                                   ┌──────────────────┐
                                   │  MongoDB         │
                                   └──────────────────┘
Prometheus scrapes core/gateway/consumer /metrics; Grafana dashboards on top.
```

## Quick Start

### Docker (recommended)

```bash
docker compose up --build
```

Starts MongoDB, Redis, core (`:4000`), gateway (`:4001`), frontend
(http://localhost:5173), Prometheus (`:9090`), and Grafana (`:3001`,
admin/admin local only). `JWT_SECRET` defaults to a local placeholder;
override it via a root `.env` file or your shell environment.

### Manual

#### Prerequisites
- Node.js 18+
- MongoDB
- Redis

### Backend

```bash
cd backend
cp .env.example .env
# Edit .env with your MongoDB, Redis, SMTP, and JWT secrets
npm install
npm start
```

Runs both `core-service` (port 4000) and `gateway-service` (port 4001).

### Frontend

```bash
cd frontend
cp .env.example .env
npm install
npm run dev
```

Open http://localhost:5173

## Environment Variables

| Variable | Service | Description |
|----------|---------|-------------|
| `MONGODB_URI` | core | MongoDB connection string |
| `REDIS_URL` | both | `redis://` or `rediss://` TLS URL |
| `JWT_SECRET` | both | Token signing secret |
| `SMTP_USER/PASS` | core | Gmail app password for OTP |
| `FRONTEND_URL` | both | CORS origin (e.g. Vercel URL) |
| `VITE_API_URL` | frontend | Core service URL |
| `VITE_GATEWAY_URL` | frontend | WebSocket gateway URL |

## Health Checks

- Core: `GET /health` on port 4000
- Gateway: `GET /health` on port 4001

## Role-Based Access

- **User**: Fitness dashboard, macro tracker, checklist, AI coach
- **Coach**: Assigned-client matrix, metric logging/verification, live notifications
- **Guest demo**: read-only sample data in the browser; no API access

Registration always creates a `user`. The `coach` role is granted only by
presenting `COACH_INVITE_CODE` as `coachInviteCode` during OTP verification,
or afterwards via `POST /api/admin/set-role` with the `x-admin-secret`
header (`ADMIN_SECRET`). Role never derives from the email/phone identifier.
Legacy accounts that self-assigned coach before Phase 2 should be demoted
with the admin endpoint.

## Phase 2: Coach Assignment + Verified Logs + Rate Limiting

A coach can only act on clients with an **active** assignment
(`CoachClient`: invited → active/ended, unique coach+client pair).
Every coach endpoint enforces this and returns `403` otherwise.

| Endpoint | Who | Purpose |
|----------|-----|---------|
| `POST /api/coach/invite` `{identifier}` | coach | Invite a registered client |
| `GET /api/user/coach-invites` | user | Pending invites for me |
| `POST /api/user/coach-invites/:id/respond` `{accept}` | user | Accept/decline invite |
| `GET /api/user/coach` | user | My active coach |
| `GET /api/coach/clients` | coach | Only my assigned active clients |
| `POST /api/coach/clients/:clientId/end` | coach | End assignment |
| `POST /api/user/metrics` | user | Submit log → `pending` |
| `POST /api/coach/metrics` | coach | Log for assigned client → `verified` |
| `GET /api/user/metrics` | user | Chart data: verified only (`?includePending=true` for own preview) |
| `GET /api/coach/review-queue` | coach | Pending logs of assigned clients |
| `POST /api/coach/metrics/:id/verify` / `/reject` `{reason}` | coach | Decide a pending log (terminal) |
| `POST /api/coach/notify`, `PATCH /api/coach/client/:id/macros` | coach | Assigned clients only |
| `POST /api/admin/set-role` `{identifier, role}` | admin secret | Promote/demote |

Log lifecycle: `pending → verified | rejected` (decided logs are terminal).
Coach-entered logs start verified because the coach is the verifier;
user-submitted logs start pending. Charts aggregate verified logs only;
pre-Phase-2 rows without a status still count as verified.

### Rate limits (Redis token bucket, atomic Lua)

| Scope | Default | Key | On Redis failure |
|-------|---------|-----|------------------|
| Auth/OTP | 5 burst / 5 min | IP + identifier | Fail-closed `503` |
| General API | 120 burst / 1 min | User id, else IP | Fail-open (logged) |

Responses carry `X-RateLimit-Limit`/`X-RateLimit-Remaining`; excess
requests get `429` with `Retry-After`. Tune via `RATE_LIMIT_*` env vars.

## Phase 3: Redis Streams Write Pipeline

Metric logs, routine updates, and macro updates are published to a Redis
Stream (`gpluspro:metric-events`) and applied to MongoDB by a separate
consumer process (`backend/consumer-service.js`, `npm run start:consumer`,
compose service `consumer`). The old in-memory write buffer is gone: it
lost writes on crash while reporting success.

```
POST /api/coach/metrics ─┐
POST /api/user/metrics ──┤ XADD (eventId = Idempotency-Key or uuid)
PATCH routine/macros ────┘        │
                                  ▼
                    consumer group (XREADGROUP)
                    batch + coalesce state snapshots
                    bulkWrite upserts ──► MongoDB
                    XACK only after write succeeds
```

- **At-least-once + idempotency:** a consumer that crashes after writing
  but before ACK causes redelivery. Metric documents upsert on a unique
  sparse `eventId` index (`$setOnInsert`), so redelivery cannot duplicate
  a log. Clients may send `Idempotency-Key` to make HTTP retries safe.
- **API contract:** write endpoints return `202 {queued, eventId, ...}`;
  reads may lag briefly until the consumer applies the event. If Redis is
  unavailable at publish time the API returns `503` — never a silent
  in-memory buffer.
- **Recovery:** entries idle beyond `STREAM_RECLAIM_IDLE_MS` are reclaimed
  with `XAUTOCLAIM` from crashed consumers. Entries failing
  `STREAM_MAX_DELIVERIES` times (and unparseable poison entries) move to
  the dead-letter stream `gpluspro:metric-events:dlq` with the reason.
- **Batching/write reduction:** the consumer batches up to
  `STREAM_BATCH_SIZE` events per `STREAM_BATCH_WINDOW_MS`, coalesces
  routine/macros snapshots (latest per user/date wins; metric logs are
  append-only and never coalesced away), and issues one `bulkWrite` per
  collection. Consumer logs expose `eventsReceived` vs `writeOps`
  counters; write reduction is measured as `1 - writeOps/events` on a
  defined workload in Phase 4 — no percentage is claimed until measured.
- Phase 2 semantics are preserved: assignment checks happen before
  publish, user logs enter as `pending`, coach logs as `verified`.

### Crash test (0 lost / 0 duplicates)

```bash
docker compose up -d mongo redis
cd backend && npm run crash-test -- --events 200 --kills 10 --cleanup
```

Publishes 200 events plus exact duplicates, SIGKILLs the consumer 10
times mid-processing (restarting each time), drains, and asserts MongoDB
holds exactly 200 documents with 200 unique `eventId`s. Summary JSON is
printed and written to `results/crash-test-latest.json`. Refuses
non-local Redis/Mongo targets without `--allow-remote`.
**Status: verified live (24 Dec 2026, local Docker + GitHub Actions live
verification): 200 events + 10 duplicates, consumer SIGKILLed 10 times,
0 lost / 0 duplicates.**

## Production Deployment

1. Deploy `core-service`, `gateway-service`, and `consumer-service` as separate horizontally scaled nodes
2. Point all instances to the same Redis cluster and MongoDB
3. Set `FRONTEND_URL` to your Vercel/production frontend URL
4. Deploy frontend to Vercel with `VITE_API_URL` and `VITE_GATEWAY_URL` set

## Phase 4: Observability + Load Evidence

### Prometheus metrics

Core (`:4000/metrics`), gateway (`:4001/metrics`) and consumer
(`:9100/metrics`, `METRICS_PORT`) expose Prometheus metrics via
`backend/metrics.js`. **`/metrics` is internal-only** — in compose only
Prometheus scrapes it over the internal network; do not expose it publicly
in production.

| Metric | Meaning |
|--------|---------|
| `gpluspro_http_request_duration_seconds` | HTTP latency histogram (method, route *pattern*, status) |
| `gpluspro_http_requests_total` | Request counter for rate/error panels |
| `gpluspro_cache_operations_total` | Redis cache hit/miss by cache name |
| `gpluspro_rate_limit_rejections_total` | 429s by scope (auth/api) |
| `gpluspro_stream_events_total` | Stream publish/consume/ack/dlq/reclaim by event type |
| `gpluspro_stream_pending_entries` | Consumer lag: delivered-but-unACKed entries (XPENDING, refreshed on scrape) |
| `gpluspro_socket_connections` | Connected Socket.io clients per gateway node |
| `gpluspro_notification_latency_seconds` | Publish timestamp → gateway socket emit |
| `gpluspro_nodejs_*`, `gpluspro_process_*` | Default Node/process metrics (event-loop lag, memory) |

Route labels use Express route patterns (`/api/user/routine/:date`), never
raw URLs, to keep label cardinality bounded.

### Grafana

`docker compose up` provisions Grafana at http://localhost:3001
(admin/admin, local only) with the Prometheus datasource and the
**G+PRO Overview** dashboard (`monitoring/grafana/`): API p50/p95/p99 and
p95 by route, request/error rate, socket connections, stream pending,
stream event rates, cache hit ratio, rate-limit rejections, notification
latency p95, Node memory and event-loop lag. Prometheus UI:
http://localhost:9090 (targets core/gateway/consumer should be UP).

### Load tests (measure, don't assume)

```bash
docker compose up --build -d
# API latency (k6): health + optional authenticated reads
TARGET=http://localhost:4000 TOKEN=<jwt> PEAK_VUS=100 k6 run load/k6-api.js
# Socket connections + optional notification latency (coach JWT for NOTIFY)
cd backend && npm ci && cd ..
GATEWAY_URL=http://localhost:4001 TOKEN=<jwt> CONNECTIONS=1000 \
  RAMP_MS=10000 HOLD_MS=30000 node load/socket-load.js
```

Results land in `results/k6-api-summary.json` and
`results/socket-load-latest.json`. Before quoting any number, record the
environment with it: machine CPU/RAM, which compose services ran, instance
counts per service, and whether Redis/Mongo were local or remote. A p95 or
connection count without that context is not defensible, and no target
number (connections, p95) is claimed until a run actually shows it —
threshold failures in k6 are results, not script errors.

### Write-reduction benchmark

```bash
cd backend && npm run write-benchmark -- --events 1000 --batch-size 100
# optional real-Mongo sink (throwaway DB): add --live
```

Compares one-write-per-event (direct) against consumer batching/coalescing
and writes `results/write-benchmark-latest.json`. Two reductions are
reported separately: **write-op reduction** (individual updates inside
bulkWrite) and **round-trip reduction** (MongoDB write commands: direct =
1/event, batched = 1 bulkWrite per collection per batch). Never quote one
as the other.

Profiles (`--profile mixed|high-frequency|all`, default `mixed`):

| Profile | Workload | Batch | Write-op reduction | Round-trip reduction |
|---|---|---|---|---|
| `mixed` | 60% snapshots / 40% append-only logs, 20 users | 100 | 48% (measured live + fake) | 97% (1000 → 30 commands) |
| `high-frequency` | 90% checklist/macros snapshots / 10% append-only, 20 users | 1000 | 88.2% (measured live MongoDB) | 99.7% (1000 → 3 commands) |

```powershell
cd backend
npm run write-benchmark -- --profile all
$env:MONGODB_URI="mongodb://localhost:27018/gpluspro_fitness"  # 27017 if free
npm run write-benchmark -- --profile all --live
cd ..
```

High-frequency trade-off: bigger batches coalesce repeated snapshots but
delay MongoDB visibility of the latest state (eventually consistent reads;
the Redis Stream remains the durable record). Match consumer
`STREAM_BATCH_SIZE`/`STREAM_BATCH_WINDOW_MS` to the profile before
claiming it for the production path. Quote every percentage with its
profile workload and batch size.

### Multi-container socket load (past the single-client ceiling)

A single Windows client caps at ~1,991 connections to one destination
(ephemeral ports), which limits host-run `socket-load.js`, not necessarily
the gateway. `docker-compose.load.yml` runs generator containers on the
compose network, each with its own source IP (default 4 × 2,000 = 8,000
target). TOKEN goes in `.env.load` (gitignored) — never commit it, never
paste it in chat.

```powershell
# 1. Seed token into .env.load without printing it
cd backend
$env:MONGODB_URI="mongodb://localhost:27018/gpluspro_fitness"  # 27017 if free
$tok = node scripts/seed-loadtest-user.js
cd ..
"TOKEN=$tok" | Out-File -Encoding ascii .env.load
# 2. Stack up, then generators
docker compose up --build -d
docker compose -f docker-compose.yml -f docker-compose.load.yml --profile load up --build --scale loadgen=4 loadgen
# 3. Aggregate per-generator results
node load/aggregate-socket-results.js (Get-ChildItem results\socket-load-gen-*.json).FullName
```

Gateway horizontal scaling variant (3 replicas, Redis adapter fan-out;
host port 4001 removed by the override, generators use `gateway:4001`
internally):

```powershell
docker compose -f docker-compose.yml -f docker-compose.scale.yml -f docker-compose.load.yml up --build -d --scale gateway=3
docker compose -f docker-compose.yml -f docker-compose.scale.yml -f docker-compose.load.yml --profile load up --build --scale loadgen=4 loadgen
node load/aggregate-socket-results.js (Get-ChildItem results\socket-load-gen-*.json).FullName
docker compose -f docker-compose.yml -f docker-compose.scale.yml -f docker-compose.load.yml down
docker compose up -d   # restore normal single-gateway stack with host ports
```

Notification latency: seed a coach token
(`$env:SEED_ROLE="coach"` before the seed script) and set
`$env:LOADGEN_NOTIFY="1"` before the generator run; generators emit
`coach:notify` and measure `alarm:trigger` latency. Note all sockets share
one user/coach identity, so this measures broadcast fan-out to that user's
room, not distinct-user behaviour.

Claim wording: only quote a connection total that an aggregate result
file actually shows, with generator count, gateway instance count, hold
time and machine.

### Measured results (24 Dec 2026, local Docker, 12-CPU/13 GB Windows laptop)

Single instance each of core/gateway/consumer, local MongoDB/Redis:

| Test | Result |
|---|---|
| Crash durability | 200 events + 10 duplicates, 10 consumer SIGKILLs, **0 lost / 0 duplicates** |
| WebSocket connections | **8,000 sustained 30 s on 1 gateway** (4 generator containers), 0 disconnects/errors, connect p95 19 ms |
| API latency (k6) | 100 VUs, authenticated reads + health, **p95 59 ms**, 0% failures, 7,562 iterations (rate limit raised for the test) |
| Notification latency | Broadcast fan-out to 1,000 sockets sharing one coach identity, **p50 29 ms / p95 88 ms / p99 107 ms**, 29,000 samples |
| Write reduction, mixed | 48% fewer write ops, 97% fewer MongoDB write round-trips (batch 100) |
| Write reduction, high-frequency | 88.2% fewer write ops, 99.7% fewer round-trips (batch 1000; see trade-off above) |

CI and the live-verification workflow (crash test + benchmark + full-stack
smoke checks) run on every push / `verify/**` branch. Numbers above are
local-environment measurements, quoted with their workload and setup.

### From results to resume

Run crash test (Phase 3), k6, socket load and the benchmark against the
compose stack, commit the `results/*.json` files with the environment
noted, then write resume bullets from those files only.
