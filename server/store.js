const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { createClient } = require('redis');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'typeahead.db');
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const CACHE_MAX_SIZE = parseInt(process.env.CACHE_MAX_SIZE || '10000');
const RECENCY_WEIGHT = parseFloat(process.env.RECENCY_WEIGHT || '0.2');
const FREQUENCY_WEIGHT = parseFloat(process.env.FREQUENCY_WEIGHT || '0.8');

// sqlite db
fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
const db = new Database(DB_PATH);
const redis = createClient({ url: REDIS_URL });
redis.connect().catch(console.error);

// LRU Cache for recent queries
class LRUCache {
  constructor(maxSize) {
    this.maxSize = maxSize;
    this.cache = new Map(); // query -> { freq, lastAccess, recency }
    this.stats = { hits: 0, misses: 0, evictions: 0 };
  }
  get(query) {
    if (this.cache.has(query)) {
      const entry = this.cache.get(query);
      entry.lastAccess = Date.now();
      this.stats.hits++;
      return entry;
    }
    this.stats.misses++;
    return null;
  }
  set(query, freq) {
    const now = Date.now();
    if (this.cache.has(query)) {
      const entry = this.cache.get(query);
      entry.freq = (entry.freq || 0) + freq;
      entry.lastAccess = now;
      entry.recency += freq;
    } else {
      if (this.cache.size >= this.maxSize) {
        // evict LRU (oldest lastAccess)
        let oldestKey = null;
        let oldestTime = Infinity;
        for (const [k, v] of this.cache.entries()) {
          if (v.lastAccess < oldestTime) { oldestTime = v.lastAccess; oldestKey = k; }
        }
        if (oldestKey) { this.cache.delete(oldestKey); this.stats.evictions++; }
      }
      this.cache.set(query, { freq, lastAccess: now, recency: freq });
    }
  }
  size() { return this.cache.size; }
  getStats() { return { ...this.stats, size: this.cache.size }; }
  getEntry(query) { return this.cache.get(query); }
}

const recencyCache = new LRUCache(CACHE_MAX_SIZE);

// simple metrics
const metrics = {
  cacheHits: 0,
  cacheMisses: 0,
  redisReads: 0,
  redisWrites: 0,
  dbReads: 0,
  dbWrites: 0,
  suggestLatencies: [],
};

// simulated cache nodes
const CACHE_NODES = ['A','B','C'];
function assignNode(prefix){
  let h=0; for(let i=0;i<prefix.length;i++) h = (h*31 + prefix.charCodeAt(i))>>>0; return CACHE_NODES[h % CACHE_NODES.length];
}

// in-memory sorted index
let index = []; // {query, count, last_searched_at}

// buffer for batch writes
const buffer = new Map();
let bufferCount = 0;

const RECENT_KEY = 'recent:queries';

function ensureSchema(){
  db.exec(`CREATE TABLE IF NOT EXISTS search_queries (
    query TEXT PRIMARY KEY,
    count INTEGER DEFAULT 0,
    last_searched_at TEXT
  )`);
}

async function loadDataIfNeeded(){
  const row = db.prepare('SELECT COUNT(*) as c FROM search_queries').get();
  if (row.c >= 100000) { console.log('DB already has data:', row.c); metrics.dbReads++; return; }

  // Try to find a main data file in repo root 'data/' (relative to server)
  const mainDataPath = path.join(__dirname, 'data', 'user-ct-test-collection-02.txt');
  if (!fs.existsSync(mainDataPath)){
    // fallback to generated CSV
    const csvPath = path.join(__dirname, 'data.csv');
    if (!fs.existsSync(csvPath)){
      console.log('No main data file found; generating sample dataset...');
      await new Promise((res,rej)=>{
        const cp = require('child_process').spawn('node',['scripts/generate_dataset.js'],{cwd: __dirname, stdio:'inherit'});
        cp.on('exit',res); cp.on('error', rej);
      });
    }
    // load the csv as before
    console.log('Loading CSV into SQLite...');
    const lines = fs.readFileSync(csvPath,'utf8').split('\n').slice(1).filter(Boolean);
    const batchSize = 1000; let inserted=0;
    const insertStmt = db.prepare('INSERT INTO search_queries(query,count,last_searched_at) VALUES (?, ?, ?) ON CONFLICT(query) DO UPDATE SET count = search_queries.count + excluded.count, last_searched_at = MAX(search_queries.last_searched_at, excluded.last_searched_at)');
    const insertMany = db.transaction((rows)=>{ for(const r of rows) insertStmt.run(r.q, r.c, r.ts); });
    for (let i=0;i<lines.length;i+=batchSize){
      const slice = lines.slice(i,i+batchSize);
      const rowsToInsert = slice.map(ln=>{ const parts = ln.split(','); return { q: parts[0], c: parseInt(parts[1])||0, ts: parts[2]||new Date().toISOString() }; });
      insertMany(rowsToInsert);
      metrics.dbWrites += rowsToInsert.length;
      inserted += slice.length;
      console.log('Inserted', inserted, 'of', lines.length);
    }
    return;
  }

  // If main data file exists, stream and aggregate counts per query, then write once
  console.log('Importing main data file into SQLite:', mainDataPath);
  const rl = require('readline').createInterface({ input: fs.createReadStream(mainDataPath) });
  const agg = new Map();
  let lineNo = 0;
  for await (const line of rl){
    lineNo++;
    if (!line) continue;
    // file appears to be tab-separated with fields: id \t query \t timestamp \t count? \t ...
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    const q = parts[1].trim(); if (!q) continue;
    const parsedDate = parts[2] ? new Date(parts[2]) : null;
    const ts = (parsedDate && !isNaN(parsedDate)) ? parsedDate.toISOString() : new Date().toISOString();
    const cnt = parts[3] && !isNaN(Number(parts[3])) ? Number(parts[3]) : 1;
    const cur = agg.get(q) || { count: 0, last: null };
    cur.count += cnt;
    if (!cur.last || new Date(ts) > new Date(cur.last)) cur.last = ts;
    agg.set(q, cur);
    if (lineNo % 200000 === 0) console.log('Processed lines:', lineNo);
  }

  console.log('Aggregated unique queries:', agg.size);
  // write into sqlite in batches
  const insertStmt2 = db.prepare('INSERT INTO search_queries(query,count,last_searched_at) VALUES (?, ?, ?) ON CONFLICT(query) DO UPDATE SET count = search_queries.count + excluded.count, last_searched_at = MAX(search_queries.last_searched_at, excluded.last_searched_at)');
  const insertMany2 = db.transaction((rows)=>{ for(const r of rows) insertStmt2.run(r.q, r.c, r.ts); });
  const batch = [];
  let written = 0;
  for (const [q, v] of agg.entries()){
    batch.push({ q, c: v.count, ts: v.last });
    if (batch.length >= 1000){ insertMany2(batch); written += batch.length; metrics.dbWrites += batch.length; batch.length = 0; console.log('Wrote', written); }
  }
  if (batch.length){ insertMany2(batch); written += batch.length; metrics.dbWrites += batch.length; }
  console.log('Finished writing', written, 'rows to SQLite');
}

async function buildIndex(){
  const res = db.prepare('SELECT query,count,last_searched_at FROM search_queries').all();
  metrics.dbReads += 1;
  index = res.map(r=>({query: r.query, ql: r.query.toLowerCase(), count: Number(r.count||0), last_searched_at: r.last_searched_at}));
  index.sort((a,b)=> a.ql.localeCompare(b.ql));
  console.log('Built index, entries=', index.length);
}

function lower(s){ return s ? s.toLowerCase() : '' }

function binarySearchPrefix(arr, prefix){
  let lo=0, hi=arr.length-1, first=-1;
  while(lo<=hi){
    const mid = (lo+hi)>>1;
    const v = arr[mid].ql;
    if (v.startsWith(prefix)) { first = mid; hi = mid-1; }
    else if (v < prefix) lo = mid+1;
    else hi = mid-1;
  }
  return first;
}

function collectMatches(prefix, limit=10){
  const start = binarySearchPrefix(index, prefix);
  const out = [];
  if (start===-1) return out;
  for (let i=start;i<index.length && out.length<1000;i++){
    if (!index[i].ql.startsWith(prefix)) break;
    out.push(index[i]);
  }
  return out.slice(0,1000);
}

function scoreItem(item){
  // Get recency from LRU cache if available
  const cacheEntry = recencyCache.getEntry(item.query);
  const recentCount = cacheEntry ? cacheEntry.recency : (item.recent || 0);
  // weighted score: frequency + recency
  return FREQUENCY_WEIGHT * item.count + RECENCY_WEIGHT * recentCount;
}

async function getSuggestions(prefix){
  const startTs = Date.now();
  const node = assignNode(prefix);
  const nodeName = `Node${node}`;
  const redisKey = `${nodeName}:prefix:${prefix}`;
  metrics.redisReads++;
  const cached = await redis.get(redisKey);
  if (cached){ metrics.cacheHits++; console.log(`[CacheHit] prefix=${prefix} node=${nodeName}`); metrics.suggestLatencies.push(Date.now()-startTs); return JSON.parse(cached); }
  metrics.cacheMisses++; console.log(`[CacheMiss] prefix=${prefix} node=${nodeName}`);
  const matches = collectMatches(prefix, 10);
  // fetch recent counts from redis
  const pipe = redis.multi();
  matches.forEach(m=> pipe.zScore(RECENT_KEY, m.query));
  const res = await pipe.exec();
  metrics.redisReads += matches.length;
  matches.forEach((m,i)=> m.recent = Number(res[i]) || 0);
  const scored = matches.map(m=>({ query: m.query, score: scoreItem(m) }));
  scored.sort((a,b)=> b.score - a.score);
  const top = scored.slice(0,10);
  await redis.set(redisKey, JSON.stringify(top), { EX: 300 });
  metrics.redisWrites++;
  metrics.suggestLatencies.push(Date.now()-startTs);
  return top;
}

// invalidate prefixes when query updates: simple approach - delete keys for prefixes up to len 10
async function invalidatePrefixesForQuery(q){
  const ql = lower(q);
  const keys = new Set();
  // prefixes from the start
  const maxPrefixLen = Math.min(30, ql.length);
  for(let len=1; len<=maxPrefixLen; len++){
    const p = ql.slice(0,len);
    const node = assignNode(p); const nodeName = `Node${node}`;
    keys.add(`${nodeName}:prefix:${p}`);
  }
  // also prefixes starting at each word boundary to capture "what is", "is ai", etc.
  const wordBoundaries = [0];
  for(let i=0;i<ql.length;i++) if (ql[i] === ' ') wordBoundaries.push(i+1);
  for(const start of wordBoundaries){
    for(let len=1; len<=Math.min(30, ql.length-start); len++){
      const p = ql.slice(start, start+len);
      if (!p) continue;
      const node = assignNode(p); const nodeName = `Node${node}`;
      keys.add(`${nodeName}:prefix:${p}`);
    }
  }
  const keyList = Array.from(keys);
  if (keyList.length){ metrics.redisWrites += keyList.length; await redis.del(keyList); console.log(`[CacheInvalidation] keys_deleted=${keyList.length}`); }
}

// batch flush
async function flushBuffer(){
  if (buffer.size===0) return;
  const entries = Array.from(buffer.entries()); buffer.clear(); bufferCount=0;
  // aggregate into upserts
  const insertStmt = db.prepare('INSERT INTO search_queries(query,count,last_searched_at) VALUES (?, ?, ?) ON CONFLICT(query) DO UPDATE SET count = search_queries.count + excluded.count, last_searched_at = MAX(search_queries.last_searched_at, excluded.last_searched_at)');
  const insertMany = db.transaction((rows)=>{ for(const r of rows) insertStmt.run(r[0], r[1], new Date().toISOString()); });
  insertMany(entries);
  metrics.dbWrites += entries.length;
  console.log(`[BatchWriter] Flushed ${entries.length} buffered entries`);
}

// record a search query: update recency cache and add to batch buffer
function recordSearch(query) {
  const ql = query.toLowerCase();
  // add to recency cache
  recencyCache.set(ql, 1);
  // add to batch buffer
  const prev = buffer.get(ql) || 0;
  buffer.set(ql, prev + 1);
  bufferCount++;
  // flush if threshold reached
  if (bufferCount >= 100) {
    flushBuffer().catch(err => console.error('Flush error:', err));
  }
}

// periodic flush
setInterval(()=>{ flushBuffer().catch(err=>console.error(err)); }, 5000);

async function initStore(){
  ensureSchema();
  await loadDataIfNeeded();
  await buildIndex();
}

module.exports = {
  initStore,
  getSuggestions,
  invalidatePrefixesForQuery,
  flushBuffer,
  recordSearch,
  redis,
  RECENT_KEY,
  metrics,
  assignNode,
  recencyCache,
  CACHE_MAX_SIZE,
  RECENCY_WEIGHT,
  FREQUENCY_WEIGHT,
};
