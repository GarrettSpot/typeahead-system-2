# Typeahead System (Local, production-inspired)

Run the stack (starts Redis and the app):

```bash
docker compose up
```

Then inside `server` (or in the container) install and run dev server (the app uses a local SQLite file):

```bash
cd server
npm install
npm run gen-data   # generate data.csv (100k rows)
npm run dev
```

APIs:
- `GET /suggest?q=prefix` — returns up to 10 suggestions.
- `POST /search` — {query} increments recent counters and buffers writes into a local SQLite DB.
- `GET /cache/debug?prefix=...` — cache node assignment and key.
- `GET /metrics` — simple metrics (p50/p95, cache hit rate).

Design notes:
- Single Redis instance, simulating 3 logical nodes with consistent hashing: hash(prefix) % 3.
- In-memory sorted index used for fast prefix lookup (binary search + scan).
- Redis stores cached suggestion lists per-node key with TTL 5 minutes.
- Batch writer flushes buffered search updates every 5s or after 100 updates (aggregated upserts).
- Ranking: `0.8 * historical_count + 0.2 * recent_count`.
# Typeahead System

Optional: download the full AOL dataset from Kaggle
- Dataset: https://www.kaggle.com/datasets/dineshydv/aol-user-session-collection-500k

How to download into `data/`:

1. Create or sign in to a Kaggle account and accept the dataset terms.
2. Install the Kaggle CLI (requires Python/pip):

```bash
pip install kaggle
```

3. Place your Kaggle API token (`kaggle.json`) into `~/.kaggle/kaggle.json` (create the directory if needed) and secure it:

```bash
mkdir -p ~/.kaggle
mv ~/Downloads/kaggle.json ~/.kaggle/kaggle.json
chmod 600 ~/.kaggle/kaggle.json
```

4. Download and unzip the dataset directly into the repo `data/` folder:

```bash
kaggle datasets download -d dineshydv/aol-user-session-collection-500k -p data --unzip
```

5. If you want the server to re-import the newly downloaded dataset, remove the existing DB file and restart the server so the bootstrap importer runs again:

On Linux/macOS:
```bash
rm server/data/typeahead.db
```

On Windows (PowerShell):
```powershell
Remove-Item server\data\typeahead.db
```

Then restart the server (`npm run dev` or `docker compose up`) to trigger the import.

Note: the repository already includes a sample dataset file `data/user-ct-test-collection-02.txt`. Replacing the data directory with the Kaggle dataset may require renaming or adapting the file format depending on which file you want the importer to read.
