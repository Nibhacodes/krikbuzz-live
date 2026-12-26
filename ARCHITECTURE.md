# Krikbuzz Live — Architecture

> **Note:** The `demo` match runs **LIVE DEMO · SIMULATED MATCH DATA** (1 delivery every 2.95s, looping forever). A real cricket data provider can plug in cleanly via a separate ingestion service feeding the same match engine.

---

## 1. System Diagram

![Krikbuzz Live System Architecture](./docs/architecture.svg)

---

## 2. Repository Structure

```text
krikbuzz-live/
├── docs/
│   └── architecture.svg         # Crisp vector system architecture diagram
├── client/                      # React + TypeScript + Vite PWA
│   ├── public/
│   │   ├── icon.svg             # Brand cricket-ball icon & favicon
│   │   ├── manifest.json        # PWA install metadata
│   │   └── sw.js                # Service Worker v2 (offline + wicket click redirect)
│   └── src/
│       ├── api.ts               # Typed fetch wrapper, auth & offline cache, WS URL builder
│       ├── types.ts             # Shared frontend contracts
│       ├── index.css            # Responsive green/white design system
│       ├── main.tsx             # React mount + SW registration (updateViaCache: 'none')
│       └── App.tsx              # Single-source-of-truth match centre UI & WS state
├── server/                      # Node.js + Express + Native `ws` + Postgres
│   ├── src/
│   │   ├── db.ts                # Pool (max: 15), auto schema DDL, idempotent seed
│   │   ├── index.ts             # Express server, API mounts, SPA static serve, hooks
│   │   ├── middleware/auth.ts   # JWT verification (`requireAuth`, `requireAdmin`)
│   │   ├── cricket/
│   │   │   ├── engine.ts        # Pure cricket math (legal overs, CRR, maidens, stands)
│   │   │   └── simulator.ts     # Locked ball writer, 2.95s demo loop, cycle pruning
│   │   ├── ws/hub.ts            # Room hub, RAM snapshot/ball cache, Buffer-and-Flush
│   │   ├── ai/
│   │   │   ├── llm.ts           # OpenAI-compatible client, 429 cooldown, 2-layer moderation
│   │   │   └── matchAi.ts       # Async commentary, grounded Q&A, G2 innings summary
│   │   └── routes/
│   │       ├── auth.ts          # /signup (forced 'fan'), /login, /me
│   │       ├── matches.ts       # /matches, /:id, /:id/balls?since=, /:id/simulate
│   │       ├── predictions.ts   # /:id/predictions, /predictions/me, /leaderboard
│   │       ├── chat.ts          # /:id/chat (sliding-window 5/10s + AI moderation)
│   │       └── ask.ts           # /:id/ask, /:id/summaries
│   ├── test-unit.mjs            # Pure cricket math & prediction scoring unit tests
│   ├── test-contract.mjs        # 11-point HTTP contract & security test suite
│   └── test-ws.mjs              # 50-client WS latency & reconnect replay test
├── README.md                    # Setup, API contract, test status, AI usage log
└── ARCHITECTURE.md              # This document
```

---

## 3. Infrastructure & Hosting

- **Single Render Node.js Web Service (Singapore):** Serves the built React SPA (`client/dist`), all REST endpoints (`/api/*`), and the native WebSocket hub (`/ws`) from a single origin.
- **Neon Serverless PostgreSQL (Singapore):** Co-located in the same AWS region for low database latency.
- **UptimeRobot:** Pings `GET /api/health` every 5 minutes to keep the Render instance warm 24×7 through January 31.
- **No unnecessary extra services:** Redis, Kafka, and microservices are intentionally omitted in the `Build` tier and documented under the 100k-fan scaling roadmap.

---

## 4. Data Model (PostgreSQL)

| Table | Key Columns | Constraints & Purpose |
| :--- | :--- | :--- |
| **`users`** | `id`, `name`, `email`, `password_hash`, `role`, `created_at` | `email UNIQUE`; `CHECK (role IN ('fan','admin'))`. Bcrypt password hashing; signup always forces `'fan'`. |
| **`matches`** | `id`, `title`, `team_a`, `team_b`, `overs_limit`, `status`, `current_innings`, `cycle`, `created_at` | `id PRIMARY KEY`. Always-live `demo` match (5 overs/side). `cycle` increments per loop while `seq` keeps rising. |
| **`balls`** | `id`, `match_id`, `seq`, `cycle`, `innings`, `over_num`, `ball_in_over`, `batsman`, `bowler`, `runs`, `extras`, `extra_type`, `is_legal`, `is_wicket`, `wicket_type`, `commentary`, `created_at` | `UNIQUE(match_id, seq)` (auto composite B-tree index). Wides/no-balls set `is_legal = FALSE`. Auto-prunes cycles `< cycle - 1` so `MAX(seq)` stays monotonic while DB storage stays lean. |
| **`predictions`** | `id`, `user_id`, `match_id`, `cycle`, `innings`, `over_num`, `bucket`, `points`, `scored`, `created_at` | `CHECK (bucket IN ('0-5','6-10','11+'))`; `UNIQUE(user_id, match_id, cycle, innings, over_num)`. Blocks duplicate predictions even under concurrent requests. |
| **`chat_messages`** | `id`, `match_id`, `user_id`, `user_name`, `text`, `created_at` | Persistent per-match chat; saved and broadcast only after passing rate limit and moderation. |

---

## 5. Key Engineering Flows

1. **Ball Delivery & Non-Blocking Fan-Out:**
   - `withMatchLock(matchId)` serializes inserts so concurrent simulator/admin calls never collide on `seq`.
   - `broadcastBall()` updates the hot RAM snapshot and 100-ball ring buffer, serializes JSON **once**, and fans out immediately to all WS clients.
   - `generateBallCommentaryAsync()` runs in the background after broadcast; stale commentary never overwrites another ball because updates match strictly on `seq`.
2. **Reconnect Replay & Crash Recovery:**
   - Connecting to `/ws?matchId=demo&since=<seq>` registers the socket immediately with `isReady = false` and an in-memory `buffer`.
   - Missed balls (`seq > since`) replay in ascending order from the 100-ball RAM ring buffer (or Postgres for older `since`, recovering even after a server crash).
   - Buffered live messages flush deduplicated (`seq > lastSentSeq`), then `isReady = true` enables direct live delivery.
3. **Grounded AI ("Compute-First, Narrate-Second"):**
   - `buildVerifiedFacts()` computes exact stats from Postgres before calling Gemini (`temperature: 0`), refusing out-of-scope questions.
   - Win Probability is calculated by a separate deterministic logistic formula (`CRR`, `RRR`, wickets in hand) — never guessed by the LLM.
   - On HTTP `429` or timeouts, a 20s cooldown switches cleanly to deterministic grounded templates.
4. **Chat Moderation & Rate Limit Order:**
   - `requireAuth (401)` → Zod validation (`400`) → Match check (`404`) → Sliding-window **5 msgs / 10s (`429`)** *before* calling AI → 2-layer moderation (`422` if abusive) → DB save & WS broadcast.

---

## 6. Security & Contract Notes

- **Write endpoints** (`POST /predictions`, `POST /chat`, `POST /simulate`) enforce server-side JWT Bearer authentication and role checks (`401` / `403`).
- **`/ws?matchId=<id>&since=<seq>`** is intentionally a **public read-only live match stream** to match the required Round 2 API contract (no JWT query parameter that could leak into logs or break automated WS tests).
- **Passwords** are hashed with `bcryptjs`; `.env` is excluded via `.gitignore`.

---

## 7. Benchmark Conditions & Trade-Offs

- **Measured Live Benchmark (`test-ws.mjs` against Render Singapore from India):**
  - 50 simultaneous `wss://` clients waited for open, then measured post-connect broadcast spread on the next live ball.
  - Observed spread: **`40 ms` – `134 ms`** (SLA `< 1000 ms`).
  - Reconnect replay (`?since=<lastSeq - 5>`): exact consecutive sequence, **`0` missed, `0` duplicates**.
  - HTTP Contract suite (`test-contract.mjs`): **`11 / 11` passed** against live URL.
- **Key Trade-Offs:**
  - *Render persistent container vs Vercel Serverless:* Serverless cannot host persistent WebSocket hubs or background simulator timers.
  - *Native `ws` vs Socket.IO:* Standard WS clients cannot connect to Socket.IO's custom framing.
  - *In-memory hot cache vs Redis:* Eliminated a `2301 ms` 50-client Postgres thundering herd down to `40–134 ms` with zero extra infra for `Build`.

---

## 8. Scaling to 100,000 Concurrent Fans (Roadmap)

1. **WebSocket layer:** Horizontally scale WS gateway nodes behind a load balancer synced via **Redis Pub/Sub** (`match:<id>`).
2. **Simulator writer:** Run a single dedicated simulator worker (or **Redis leader lock**) so multiple replicas never collide on `MAX(seq)` or diverge local RAM caches.
3. **Distributed rate limiter:** Move the 5-in-10s sliding window from process memory to **Redis**.
4. **Database & readiness:** Add PgBouncer connection pooling, read replicas for historical `/balls?since=` reads, and a separate `/api/ready` DB-connectivity probe alongside `/api/health`.
5. **Real-world ingestion:** Replace the simulator with `Cricket Data Provider → Ingestion Service → Match Engine → WebSocket Hub → React Client`.