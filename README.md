# G+PRO Fitness Platform

![CI](https://github.com/Jagan-Lenka-70/gpluspro-fitness-platform/actions/workflows/ci.yml/badge.svg)
![Live verification](https://github.com/Jagan-Lenka-70/gpluspro-fitness-platform/actions/workflows/live-verification.yml/badge.svg)

**A coach–client fitness platform with a real-time WebSocket gateway and a crash-safe Redis Streams write pipeline — every performance number below is measured by a script in this repo.**

🌐 **Live demo (frontend):** https://gpluspro-fitness-platform.vercel.app
📦 **Repository:** https://github.com/Jagan-Lenka-70/gpluspro-fitness-platform
🏗️ **Architecture deep dive:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

> **Deployment status:** the Vercel frontend above is live. The backend
> redeploy (core + gateway + consumer) with rotated secrets is pending, so
> the live demo does not yet run the current backend code. The full current
> stack runs locally with one `docker compose up --build` (see Quick Start).

## Highlights

- **Crash-safe writes:** metric logs, routine and macro updates are published
  to a Redis Stream and applied to MongoDB by an idempotent consumer
  (at-least-once delivery + unique `eventId` upserts, ACK only after write,
  `XAUTOCLAIM` recovery, dead-letter stream for poison entries).
- **Verified durability:** crash test publishes 200 events + 10 duplicates,
  SIGKILLs the consumer 10 times mid-processing, and asserts
  **0 lost / 0 duplicates** — locally and in GitHub Actions.
- **Real-time layer:** Socket.io gateway split from the REST core, Redis
  Pub/Sub adapter for multi-instance fan-out, coach notifications, routine/
  macro sync across a user's devices.
- **Coach–client assignment:** a coach can only see and act on clients with
  an active assignment; user-submitted logs start `pending` and enter charts
  only after coach verification.
- **Abuse controls:** Redis token-bucket rate limiting (atomic Lua),
  fail-closed on auth/OTP, fail-open on general API.
- **Observability:** Prometheus metrics on all three services, provisioned
  Grafana dashboard, health endpoints.
- **Evidence, not adjectives:** 36 backend tests, CI + live-verification
  workflows, k6/socket/benchmark scripts with documented workloads.

## Architecture

```mermaid
flowchart LR
    SPA["React SPA<br/>(Vite + Tailwind)"]
    CORE["core-service<br/>REST API :4000"]
    GW["gateway-service<br/>Socket.io :4001"]
    REDIS[("Redis<br/>cache · Pub/Sub · Streams<br/>rate-limit buckets")]
    CONSUMER["consumer-service<br/>batch + coalesce"]
    MONGO[("MongoDB")]
    PROM["Prometheus"]
    GRAF["Grafana"]

    SPA -->|"REST / JWT"| CORE
    SPA <-->|"WebSocket"| GW
    CORE -->|"XADD events"| REDIS
    CORE -->|"cache, OTP, rate limit"| REDIS
    GW <-->|"Pub/Sub adapter + alarms"| REDIS
    REDIS -->|"XREADGROUP"| CONSUMER
    CONSUMER -->|"bulkWrite upserts"| MONGO
    CORE -->|"reads"| MONGO
    PROM -.->|"scrape /metrics"| CORE
    PROM -.-> GW
    PROM -.-> CONSUMER
    GRAF --> PROM
```

Three backend processes, one codebase: **core** owns REST, auth and
authorization; **gateway** owns WebSockets; **consumer** owns durable
writes. They scale independently and share only Redis and MongoDB.
Full rationale, flows and failure modes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Features by role

| Role | What they get |
|---|---|
| **User** | Email-OTP login, daily routine checklist, macro tracking, metric logging (pending until coach-verified), verified-metrics charts, real-time sync across devices, coach invite accept/decline |
| **Coach** | Invite clients, assigned-client list only, log metrics for assigned clients (auto-verified), review queue to verify/reject client logs, set client macros, send live notifications |
| **Guest demo** | Read-only sample data in the browser; no API access, no socket |
| **Admin** | Promote/demote roles via `POST /api/admin/set-role` guarded by `x-admin-secret` (disabled unless `ADMIN_SECRET` is set) |

Registration always creates a `user`. The `coach` role is granted only by
presenting `COACH_INVITE_CODE` during OTP verification, or afterwards via
the admin endpoint — never derived from the email/phone identifier.

> Note: the in-app "AI coach" chat currently streams canned demo responses;
> it is a UI placeholder, not an LLM integration.

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | React 18, Vite, Tailwind CSS, Socket.io client |
| Backend | Node.js ≥18 (ES modules), Express 4, Socket.io 4 |
| Data | MongoDB + Mongoose, Redis (ioredis) — cache, Pub/Sub, Streams |
| Auth | Email OTP (Nodemailer) + JWT, bcrypt password hashing |
| Observability | prom-client, Prometheus, Grafana (provisioned dashboard) |
| Infra | Docker, Docker Compose, GitHub Actions, Vercel (frontend) |
| Load testing | k6, custom Socket.io load generators |

## Measured results

Measured **24 Dec 2026** on a local Docker stack (12-CPU / 13 GB Windows
laptop), single instance each of core/gateway/consumer, local MongoDB/Redis.
These are local-environment numbers — quote them with their workload, not as
production guarantees. Scripts: `backend/scripts/`, `load/`.

| Test | Result |
|---|---|
| Crash durability | 200 events + 10 duplicates, consumer SIGKILLed 10× → **0 lost, 0 duplicates** |
| WebSocket connections | **8,000 sustained 30 s on 1 gateway** (4 load-generator containers), 0 disconnects, connect p95 19 ms |
| API latency (k6) | 100 VUs, authenticated reads + health, **p95 59 ms**, 0% failures, 7,562 iterations (rate limit raised for the test) |
| Notification latency | Broadcast fan-out to 1,000 sockets sharing one coach identity: **p50 29 ms / p95 88 ms / p99 107 ms**, 29,000 samples |
| Write reduction — mixed workload | 60% snapshots / 40% append-only logs, batch 100 → **48% fewer write ops, 97% fewer MongoDB round-trips** |
| Write reduction — high-frequency | 90% checklist/macro snapshots / 10% logs, batch 1000 → **88.2% fewer write ops, 99.7% fewer round-trips** (larger batch = more coalescing, more read lag; see trade-offs) |

CI and the live-verification workflow (crash test + write benchmark +
full-stack smoke checks) run in GitHub Actions, so the durability and
benchmark claims are reproducible outside the author's machine.

## Quick start

```bash
docker compose up --build
```

| Service | URL / port | Notes |
|---|---|---|
| Frontend | http://localhost:5173 | React SPA (nginx) |
| Core API | http://localhost:4000/health | REST + `/metrics` |
| Gateway | http://localhost:4001/health | Socket.io + `/metrics` |
| Consumer metrics | http://localhost:9100/metrics | Prometheus scrape target |
| Prometheus | http://localhost:9090 | Targets: core, gateway, consumer |
| Grafana | http://localhost:3001 | `admin`/`admin`, local only; G+PRO Overview dashboard provisioned |
| MongoDB | `127.0.0.1:27017` | Localhost-only (change host port if local MongoDB uses it) |
| Redis | `127.0.0.1:6379` | Localhost-only, AOF enabled |

`JWT_SECRET` defaults to a local placeholder in compose; override it via a
root `.env` file or your shell environment. Never commit real secrets.

Manual run (needs local MongoDB + Redis):

```bash
cd backend && cp .env.example .env   # edit secrets
npm install && npm start             # core + gateway + consumer
cd ../frontend && npm install && npm run dev
```

## Environment variables

Backend (`backend/.env.example` is the source of truth):

| Variable | Purpose |
|---|---|
| `PORT` / `GATEWAY_PORT` | Core (4000) and gateway (4001) ports |
| `MONGODB_URI` | MongoDB connection string |
| `REDIS_URL` | `redis://` locally, `rediss://` for TLS (e.g. Upstash) |
| `JWT_SECRET`, `JWT_EXPIRES_IN` | Token signing |
| `SMTP_HOST/PORT/USER/PASS` | Gmail SMTP for OTP email (optional; falls back to console logging) |
| `FRONTEND_URL`, `CORS_ALLOWED_ORIGINS` | CORS allow-list |
| `COACH_INVITE_CODE` | Enables coach signup at OTP verification (unset = disabled) |
| `ADMIN_SECRET` | Enables `POST /api/admin/set-role` (unset = endpoint disabled) |
| `RATE_LIMIT_AUTH_CAPACITY/WINDOW_MS` | Auth/OTP bucket (default 5 / 5 min) |
| `RATE_LIMIT_API_CAPACITY/WINDOW_MS` | General API bucket (default 120 / 1 min; raise for load tests) |
| `STREAM_NAME`, `STREAM_DLQ_NAME`, `STREAM_GROUP` | Redis Streams names |
| `STREAM_BATCH_SIZE`, `STREAM_BATCH_WINDOW_MS` | Consumer batching (default 100 / 200 ms) |
| `STREAM_RECLAIM_IDLE_MS`, `STREAM_MAX_DELIVERIES` | Crash recovery / DLQ thresholds |
| `METRICS_PORT` | Consumer `/metrics` port (default 9100) |

Frontend: `VITE_API_URL`, `VITE_GATEWAY_URL` (see `frontend/.env.example`).

## API overview

All `/api/*` routes except auth require `Authorization: Bearer <JWT>`.
Write endpoints that go through the Streams pipeline return
`202 {queued, eventId, ...}`; clients may send an `Idempotency-Key` header
to make HTTP retries safe.

| Method & path | Who | Purpose |
|---|---|---|
| `POST /api/auth/send-otp` | public | Send email OTP (rate-limited, fail-closed) |
| `POST /api/auth/verify-otp` | public | Verify OTP, receive JWT; optional `coachInviteCode` |
| `GET /api/user/profile` | user/coach | Own profile |
| `GET /api/user/routine/:date` | user/coach | Daily routine (Redis-cached) |
| `PATCH /api/user/routine/:date` | user/coach | Update checklist → Stream event |
| `PATCH /api/user/macros` | user/coach | Update macros → Stream event |
| `GET /api/user/events` | user/coach | Recent events |
| `POST /api/user/metrics` | user | Submit log → `pending`, Stream event |
| `GET /api/user/metrics` | user/coach | Chart data: verified only (`?includePending=true` for own preview) |
| `POST /api/coach/invite` | coach | Invite a registered client |
| `GET /api/user/coach-invites` | user | Pending invites for me |
| `POST /api/user/coach-invites/:assignmentId/respond` | user | Accept/decline invite |
| `GET /api/user/coach` | user | My active coach |
| `GET /api/coach/clients` | coach | Only my actively assigned clients |
| `POST /api/coach/clients/:clientId/end` | coach | End assignment |
| `POST /api/coach/metrics` | coach | Log for assigned client → `verified`, Stream event |
| `GET /api/coach/review-queue` | coach | Pending logs of assigned clients |
| `POST /api/coach/metrics/:metricId/verify` · `/reject` | coach | Decide a pending log (terminal; re-decide → 409) |
| `POST /api/coach/notify` | coach | Notify an assigned client (Redis Pub/Sub → gateway) |
| `PATCH /api/coach/client/:clientId/macros` | coach | Set an assigned client's macros |
| `POST /api/admin/set-role` | admin secret | Promote/demote a user |
| `GET /health`, `GET /metrics` | internal | Health and Prometheus metrics (core/gateway/consumer) |

WebSocket events (gateway, JWT-authenticated): `routine:update` →
`routine:sync`, `macro:update` → `macro:sync`, `coach:notify` (coach only)
→ alarm broadcast, `cluster:status` on connect.

## Write pipeline

The original design buffered writes in an in-memory map and flushed every
5 seconds — a crash lost writes while the API had already reported success.
The current pipeline removes that failure mode:

```
POST /api/user/metrics ─┐
POST /api/coach/metrics ─┤ XADD  gpluspro:metric-events
PATCH routine/macros ───┘        (eventId = Idempotency-Key or UUID)
                                        │ XREADGROUP
                                        ▼
                          consumer: batch + coalesce snapshots
                          (latest per user/date wins; metric logs
                           are append-only, never coalesced away)
                                        │ bulkWrite upserts
                                        ▼
                                     MongoDB
                          XACK only after the write succeeds
```

- **At-least-once + idempotency:** a crash after writing but before ACK
  causes redelivery; metric documents upsert on a unique sparse `eventId`
  index (`$setOnInsert`), so redelivery cannot duplicate a log.
- **Recovery:** entries idle beyond `STREAM_RECLAIM_IDLE_MS` are reclaimed
  from crashed consumers with `XAUTOCLAIM`. Entries exceeding
  `STREAM_MAX_DELIVERIES` (and unparseable poison entries) move to the
  dead-letter stream `gpluspro:metric-events:dlq` with the reason.
- **Honest failure:** if Redis is unavailable at publish time the API
  returns `503` — never a silent in-memory buffer. Reads are eventually
  consistent and may lag briefly after a `202`.

## Testing & load evidence

```bash
cd backend && npm test          # 36 unit tests (authz, rate limit, streams, metrics, benchmarks)
```

```bash
# Crash durability: 200 events + duplicates, 10 consumer SIGKILLs, 0 lost/dupes
docker compose up -d mongo redis
cd backend && npm run crash-test -- --events 200 --kills 10 --cleanup

# Write-reduction benchmark (mixed / high-frequency profiles)
npm run write-benchmark -- --profile all            # counted
npm run write-benchmark -- --profile all --live     # against live MongoDB

# API latency (k6): health + authenticated reads
TOKEN=<jwt> PEAK_VUS=100 k6 run load/k6-api.js

# Socket connections + notification latency (coach JWT for NOTIFY=1)
GATEWAY_URL=http://localhost:4001 TOKEN=<jwt> CONNECTIONS=1000 \
  RAMP_MS=10000 HOLD_MS=30000 node load/socket-load.js
```

A single Windows client caps at ~1,991 connections to one destination
(ephemeral ports), so `docker-compose.load.yml` runs load-generator
containers with separate source IPs (default 4 × 2,000), and
`docker-compose.scale.yml` demonstrates gateway replicas behind the Redis
adapter. Seed load-test tokens with `backend/scripts/seed-loadtest-user.js`
(`SEED_ROLE=coach` for notification runs); tokens go in `.env.load`
(gitignored) — never commit or paste them.

GitHub Actions: **CI** (backend tests, frontend build, Docker builds,
compose validation) on every push/PR, and **Live verification** (crash test,
live benchmark, full-stack health/metrics smoke) on `verify/**` branches and
manual dispatch.

## Observability

Core (`:4000/metrics`), gateway (`:4001/metrics`) and consumer
(`:9100/metrics`) expose Prometheus metrics via `backend/metrics.js`.
**`/metrics` is internal-only** — do not expose it publicly in production.

Key series: HTTP latency histogram labelled by route *pattern* (never raw
URLs, to bound cardinality), request/error counters, cache hit/miss,
rate-limit rejections by scope, stream publish/consume/ack/dlq/reclaim
counters, stream pending gauge (consumer lag), socket connections per
gateway, notification latency histogram, and default Node/process metrics.
Grafana is provisioned with the **G+PRO Overview** dashboard
(`monitoring/grafana/`).

## Deployment

1. Deploy `core-service`, `gateway-service` and `consumer-service` as
   separate services (scale gateway/consumer replicas as needed).
2. Point all instances at the same Redis (TLS `rediss://` in production)
   and MongoDB.
3. Set `FRONTEND_URL` to the production frontend origin; set a real
   `JWT_SECRET`, `COACH_INVITE_CODE` and `ADMIN_SECRET` via the platform's
   secret store.
4. Deploy the frontend to Vercel with `VITE_API_URL` / `VITE_GATEWAY_URL`
   pointing at the deployed core/gateway.
5. Keep `/metrics` on a private network; scrape it with Prometheus.

## Security note

`.env` files were previously committed to this repository. They have been
removed from tracking, but any secret that was in them must be treated as
exposed and **rotated** (JWT secret, database/Redis credentials, SMTP app
password) before redeploying. Removing a file from tracking does not erase
Git history. Never commit real `.env` files; use `.env.example`.

## Project structure

```
backend/
  core-service.js       REST API: auth, assignment, metrics, notify
  gateway-service.js    Socket.io gateway, Redis adapter, alarms
  consumer-service.js   Redis Streams consumer (batch/coalesce/DLQ)
  streams.js            Publish/consume/idempotency logic
  rate-limit.js         Redis token-bucket limiter (atomic Lua)
  authz.js              Role/assignment/verification rules
  metrics.js            Prometheus registry + HTTP middleware
  models.js             Mongoose schemas (User, DailyRoutine, CoachClient, ClientMetric)
  scripts/              crash-test, write-benchmark, seed-loadtest-user
  test/                 36 node:test unit tests
frontend/src/           React SPA (dashboards, checklist, macro chart, chat)
load/                   k6 API test, socket load generators, aggregator
monitoring/             Prometheus config, Grafana provisioning + dashboard
docs/ARCHITECTURE.md    Design deep dive and trade-offs
docker-compose.yml      Full local stack (8 services)
docker-compose.load.yml Multi-container load generators
docker-compose.scale.yml Gateway-replica variant
.github/workflows/      CI + live verification
```

## Design decisions (summary)

- **Streams over in-memory buffering:** durability and replay beat a 5 s
  flush that silently loses writes. Cost: eventual consistency on reads.
- **Idempotency at the database:** unique `eventId` + `$setOnInsert` makes
  at-least-once delivery safe without distributed transactions.
- **Coalesce state, never logs:** routine/macro snapshots collapse to the
  latest per user/date; append-only metric logs are never dropped. That is
  why write-op reduction depends on workload mix (48% vs 88.2%).
- **Fail-closed auth, fail-open API:** OTP abuse protection must not vanish
  when Redis hiccups; general API traffic should not.
- **Assignment before access:** every coach endpoint checks an active
  `CoachClient` assignment; verification state is part of the data model,
  not a UI convention.

Full discussion: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Roadmap

- [ ] Rotate previously committed secrets and redeploy backend
      (core + gateway + consumer) so the live demo runs current code
- [ ] Coach invite / review-queue UI screens (APIs and client helpers exist)
- [ ] Replace canned AI-coach demo responses with a real model integration
- [ ] Commit `results/*.json` evidence files alongside measured claims
- [ ] Distinct-user notification load test (current run shares one identity)
