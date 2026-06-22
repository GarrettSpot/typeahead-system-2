const express = require('express');
const cors = require('cors');
const path = require('path');
const store = require('./store');

const app = express();
app.use(cors());
app.use(express.json());

// serve static client files (client folder is at project root; keep same behavior)
app.use(express.static(path.join(__dirname, 'client')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'client', 'index.html')));

function lower(s){ return s ? s.toLowerCase() : '' }

// HTTP routes
app.get('/suggest', async (req,res)=>{
  const q = lower(req.query.q||'');
  if (!q) return res.json([]);
  try{
    const results = await store.getSuggestions(q);
    res.json(results);
  }catch(err){ console.error(err); res.status(500).json({error: 'internal'}); }
});

app.post('/search', async (req,res)=>{
  const q = (req.body && req.body.query) || '';
  if (!q) return res.status(400).json({error: 'missing query'});
  
  // record search in recency cache and batch buffer
  store.recordSearch(q);
  
  // update in-memory index and recent counts
  await store.redis.zIncrBy(store.RECENT_KEY, 1, q);
  store.metrics.redisWrites++;

  // invalidate prefix cache keys
  store.invalidatePrefixesForQuery(q).catch(console.error);

  res.json({ message: 'Searched' });
});

// Batch endpoint: accept a count and perform efficient redis writes
app.post('/batch', async (req, res) => {
  const q = (req.body && req.body.query) || '';
  const count = Number((req.body && req.body.count) || 0);
  if (!q || !count || count <= 0) return res.status(400).json({ error: 'missing query/count' });

  try{
    // Use Redis MULTI/EXEC pipeline for efficiency
    const multi = store.redis.multi();
    for (let i = 0; i < count; i++) multi.zIncrBy(store.RECENT_KEY, 1, q);
    await multi.exec();
    store.metrics.redisWrites += count;
    // Trigger invalidate once for the query so store can refresh buffers as needed
    store.invalidatePrefixesForQuery(q).catch(console.error);
    res.json({ message: 'Batch accepted', count });
  }catch(err){ console.error(err); res.status(500).json({ error: 'internal' }); }
});

app.get('/trending', async (req,res)=>{
  const limit = parseInt(req.query.limit)||10;
  const rows = await store.redis.zRange(store.RECENT_KEY, 0, limit-1, { REV: true, WITHSCORES: true });
  store.metrics.redisReads++;
  const results = [];
  for(let i=0; i<rows.length; i+=2){
    results.push({ query: rows[i], recent: Number(rows[i+1]) });
  }
  res.json(results);
});

app.get('/cache/debug', async (req,res)=>{
  const prefix = lower(req.query.prefix||''); if (!prefix) return res.status(400).json({error:'prefix required'});
  const node = store.assignNode(prefix); 
  const nodeName = `Node${node}`;
  const key = `${nodeName}:prefix:${prefix}`;
  store.metrics.redisReads++;
  const hit = await store.redis.exists(key);
  res.json({ prefix, assignedNode: nodeName, redisKey: key, cacheHit: !!hit });
});

app.get('/cache/stats', (req,res)=>{
  const stats = store.recencyCache.getStats();
  const hitRatio = stats.hits + stats.misses > 0 ? (stats.hits / (stats.hits + stats.misses)) : 0;
  res.json({ 
    lru_cache: { ...stats, hitRatio: Math.round(hitRatio * 100) + '%' },
    config: { maxSize: store.CACHE_MAX_SIZE, recencyWeight: store.RECENCY_WEIGHT, frequencyWeight: store.FREQUENCY_WEIGHT }
  });
});

app.get('/metrics', (req,res)=>{
  const arr = store.metrics.suggestLatencies.slice().sort((a,b)=>a-b);
  const p50 = arr.length? arr[Math.floor(arr.length*0.5)]:0;
  const p95 = arr.length? arr[Math.floor(arr.length*0.95)]:0;
  const cacheStats = store.recencyCache.getStats();
  res.json({ 
    latency: { p50LatencyMs: p50, p95LatencyMs: p95 },
    redis: { redisReads: store.metrics.redisReads, redisWrites: store.metrics.redisWrites },
    database: { dbReads: store.metrics.dbReads, dbWrites: store.metrics.dbWrites },
    lru_cache: cacheStats,
    cache_hit_rate: store.metrics.cacheHits + store.metrics.cacheMisses ? Math.round(100*store.metrics.cacheHits/(store.metrics.cacheHits+store.metrics.cacheMisses)) + '%' : 'N/A'
  });
});

module.exports = app;
