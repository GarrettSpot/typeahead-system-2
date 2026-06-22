# Typeahead System — Report

## 1. Architecture (clear explanation)

Overview
- Purpose: local, production-inspired typeahead service that provides low-latency prefix suggestions, recency-aware ranking, and eventual persistence of search counts.
- Components:
  - Client: static frontend served from `client/` (HTML, CSS, JS). Sends `GET /suggest` and `POST /search` requests.
  - Server: Express app in `server/` (entry: `server/index.js` / `server/app.js`). Routes expose the API and static assets.
  - Store layer: `server/store.js` — contains the in-memory sorted index, Redis prefix cache logic, LRU recency cache, batch buffer, and SQLite persistence logic (via `better-sqlite3`).
  - Redis: single instance (simulated logical nodes A/B/C via consistent hashing); stores per-prefix cached suggestion lists with TTL.
  - SQLite: local persistent DB file at `server/data/typeahead.db` (configurable via `DB_PATH`). Used for historical counts and bootstrapped from the repository dataset on first run.
  - Docker compose: `docker-compose.yml` runs Redis and the app for local integration.

Data flow
- On startup the server ensures SQLite schema and runs a one-time importer (if the DB is empty) that reads `data/user-ct-test-collection-02.txt`, aggregates counts by query, and persists them.
- When a user types a prefix, the client calls `GET /suggest?q=<prefix>`.
  - The server computes the logical cache node via `hash(prefix) % 3` and checks Redis for `NodeX:prefix:<prefix>`.
  - If cache hit: return cached suggestions (low latency).
  - If miss: perform prefix lookup on the in-memory sorted index (binary search + scan), enrich with recency scores from the LRU/Redis recent counters, compute final scores, set Redis key with TTL, and return results.
- When a query is searched (`POST /search`): the server records it in an in-memory buffer and recency cache, increments the Redis recent counter (`ZINCRBY recent:queries`), invalidates affected prefix cache keys, and flushes buffered updates to SQLite periodically (every 5s or when buffer size ≥ 100).

Consistency model
- Read-mostly: suggestion reads are served from cache or in-memory index; recent counts in Redis are used for recency weighting.
- Eventual persistence: search events are buffered and flushed in batches to SQLite—some lag is expected between the search event and durable update.


## 2. Dataset source and loading instructions

Dataset
- Source file: `data/user-ct-test-collection-02.txt` included in the repository. File format (tab-separated): id<TAB>query<TAB>timestamp<TAB>count<TAB>url (example lines exist in the file).

Loading behavior
- On first server run the app checks the `search_queries` table in SQLite. If empty, it streams `data/user-ct-test-collection-02.txt`, aggregates identical query strings (case-insensitive normalization applied for indexing), and writes aggregated rows into SQLite within a transaction.

Local run (development)
1. Install deps and start the server locally (non-Docker):

```bash
cd server
npm install
npm run dev
```
- `npm run dev` uses `nodemon` to hot-reload during development.
- The server will build the in-memory index after the DB is ready and may log `[Import]` or `[Index]` messages during boot.

2. Docker (recommended for parity):

```bash
docker compose build
docker compose up
```
- Compose starts Redis and the app. The app copies the `data/` file into the image and performs the same bootstrap import on first run.

Notes
- DB file location: `server/data/typeahead.db` inside the project (or inside container at `/app/server/data/typeahead.db`).
- If you modify `data/user-ct-test-collection-02.txt` and want to reimport, remove the DB file and restart the server to trigger import.


## 3. API documentation

Base URL: server root (served statically). Examples assume `http://localhost:3000`.

1) GET /suggest
- Purpose: return up to 10 prefix suggestions ranked by combined historical + recency score.
- Query params:
  - `q` (string, required): prefix to suggest for.
- Response: JSON array of suggestion objects: `[{ query: string, score: number, count?: number, recent?: number }, ...]`
- Example:
```bash
curl 'http://localhost:3000/suggest?q=iph'
```

2) POST /search
- Purpose: record a search event for `query` (increments recency counters and buffers updates for persistence).
- Body: JSON `{ "query": "your query string" }`
- Response: `{ message: 'Searched' }` on success.
- Example:
```bash
curl -XPOST -H 'Content-Type: application/json' http://localhost:3000/search -d '{"query":"iphone"}'
```

3) POST /batch
- Purpose: efficiently increment Redis recent counters `count` times for a single `query` (used by the frontend batch runner).
- Body: `{ "query": "...", "count": 1000 }`
- Response: `{ message: 'Batch accepted', count: <count> }`

4) GET /cache/debug
- Purpose: debug which logical cache node and Redis key a prefix maps to.
- Query params: `prefix` (string, required)
- Response: `{ prefix, assignedNode: 'NodeA'|'NodeB'|'NodeC', redisKey: '<NodeX:prefix:...>', cacheHit: boolean }
- Example:
```bash
curl 'http://localhost:3000/cache/debug?prefix=iph'
```

5) GET /cache/stats
- Purpose: return LRU recency cache statistics and server cache config.
- Response: `{ lru_cache: { hits, misses, evictions, size, hitRatio }, config: { maxSize, recencyWeight, frequencyWeight } }
```

6) GET /metrics
- Purpose: basic performance and operational metrics (latencies, redis/db counters, lru cache stats).
- Response: `{ latency: { p50LatencyMs, p95LatencyMs }, redis: {...}, database: {...}, lru_cache: {...}, cache_hit_rate: 'xx%' }
```

Notes
- The `/trending` endpoint was intentionally removed from the UI and server in the current codebase.


## 4. Design choices and trade-offs

Key choices
- In-memory sorted index (array of { query, ql, count, last_searched_at })
  - Pros: extremely fast prefix lookup (binary search + local scan); minimal external I/O for cold reads.
  - Cons: memory usage grows with dataset size; requires reloading or incremental updates for new queries.

- Redis prefix cache with consistent-hash mapping to logical nodes (`NodeA/B/C`)
  - Pros: demonstrates distributed cache concepts and caches entire suggestion payloads (reduces compute + DB hits).
  - Cons: cache invalidation is complex — the system invalidates prefixes on updates but there is a window of staleness until invalidation completes and new cache is populated.

- LRU recency-aware in-memory cache (O(1) ops)
  - Pros: captures recent query activity with low overhead; combines recency with historical counts for ranking.
  - Cons: single-process memory; not replicated across instances (if scaled horizontally you'd need a shared recency store or consistent replication).

- Buffered/batched writes to SQLite
  - Pros: improves write throughput by aggregating frequent search events and applying transactional upserts — reduces write amplification.
  - Cons: introduces durability lag (events are buffered before being persisted). A crash between buffer flushes can lose recent increments.

- SQLite (better-sqlite3) vs Postgres
  - Chosen for local simplicity and zero-maintenance persistence.
  - Pros: no external DB server needed; fast for local workloads and simple transactional support.
  - Cons: concurrency and scaling limitations vs a full RDBMS; for production multi-node scenarios, migrate to Postgres or another durable store.

- Scoring formula
  - Default: score = FREQUENCY_WEIGHT * historical_count + RECENCY_WEIGHT * recent_count
  - Trade-offs: simple and explainable; may need normalization and decay functions for long-term trending vs bursty traffic.


## 5. Performance report

How to measure
- Use the built-in metrics endpoint `GET /metrics` to gather p50/p95 suggestion latencies, Redis and DB read/write counters, and LRU stats.
- For load testing, run the client batch writer or a dedicated tool (e.g. `hey`, `wrk`) to generate parallel `POST /search` events and measure server responsiveness.

Observed / expected behavior
- Cold suggestion miss: when a prefix is not in Redis, the server falls back to the in-memory index + recency aggregation. This involves CPU-bound work (binary search + scoring) and Redis/DB lookups for recency/historical counts; expect request latency in the low tens to couple-hundreds of milliseconds depending on environment.
- Warm/cached suggestion hit: when Redis has `NodeX:prefix:<prefix>` cached, response latency is very low (single Redis GET + JSON parse), typically <10-20ms on modern local machines.
- Search write throughput: `POST /search` is designed to be low-cost per request (increments Redis recent counter and buffers the event). High-volume bursts are handled by the batch buffer + periodic flush to SQLite. The system can sustain high QPS for recording searches, provided Redis handles the increments.

Tuning knobs and recommendations
- `CACHE_MAX_SIZE`: reduce memory use of the LRU recency cache or increase to capture more recency signals.
- `RECENCY_WEIGHT` / `FREQUENCY_WEIGHT`: tune ranking sensitivity to recent bursts vs historical popularity.
- Buffer flush policy: `FLUSH_INTERVAL_MS` (default 5000) and `FLUSH_THRESHOLD` (default 100) tradeoff between durability and write efficiency.
- Redis TTL on prefix keys (default 300s): shorter TTL reduces staleness window on writes but increases cache misses and backend load.

Example quick benchmark (local)
- Run a simple batch of 10k concurrent POST /search requests using the client batch UI or a tool. Monitor `/metrics` before/after.

Suggested next steps for a production-oriented rollout
- Replace SQLite with Postgres for multi-process durability and scaling.
- Move recency counters and rate-limits into Redis hashes or a time-decayed structure (to allow horizontal scale without per-process LRU).
- Add background workers (separate process) to perform flush-to-DB and heavy index rebuilds.
- Add telemetry export (Prometheus) for long-term monitoring.


---

Report generated: ${new Date().toISOString()}

