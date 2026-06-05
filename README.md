# G+PRO Fitness Platform

Production-ready, horizontally scalable fitness platform with Cult.fit-inspired obsidian UI, real-time WebSocket clustering, and Redis write-through caching.

## Architecture

```
┌─────────────┐     REST/JWT      ┌──────────────────┐
│  React SPA  │◄─────────────────►│  core-service    │
│  (Vite)     │                   │  :4000           │
└──────┬──────┘                   └────────┬─────────┘
       │                                   │
       │ WebSocket                         │ Write buffer
       ▼                                   ▼ (5s flush)
┌─────────────┐     Redis Adapter  ┌──────────────────┐
│  gateway    │◄──────────────────►│  Redis Cluster   │
│  :4001      │     Pub/Sub        │  (TLS rediss://) │
└─────────────┘                    └────────┬─────────┘
                                            │
                                            ▼
                                   ┌──────────────────┐
                                   │  MongoDB         │
                                   └──────────────────┘
```

## Quick Start

### Prerequisites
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
- **Coach**: Client matrix, metric logging, live notifications

Use an email containing `coach` during signup to get coach role (dev convenience).

## Production Deployment

1. Deploy `core-service` and `gateway-service` as separate horizontally scaled nodes
2. Point all instances to the same Redis cluster and MongoDB
3. Set `FRONTEND_URL` to your Vercel/production frontend URL
4. Deploy frontend to Vercel with `VITE_API_URL` and `VITE_GATEWAY_URL` set
