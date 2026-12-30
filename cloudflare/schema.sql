-- D1 schema for roblox-live-catalog Worker
CREATE TABLE IF NOT EXISTS movies (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  year INTEGER,
  kind TEXT NOT NULL DEFAULT 'movie',
  poster TEXT,
  page_url TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  movie_id INTEGER NOT NULL,
  header TEXT NOT NULL,
  filename TEXT,
  size_text TEXT,
  size_bytes INTEGER,
  quality TEXT,
  hubcloud_url TEXT NOT NULL UNIQUE,
  hubdrive_url TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_movie ON files(movie_id);
CREATE TABLE IF NOT EXISTS cache_state (
  movie_id INTEGER PRIMARY KEY,
  title TEXT,
  year INTEGER,
  state TEXT NOT NULL DEFAULT 'idle',
  phase TEXT,
  duration REAL,
  total_chunks INTEGER,
  total_frames INTEGER,
  chunks_ready INTEGER NOT NULL DEFAULT 0,
  audio_ready INTEGER NOT NULL DEFAULT 0,
  chunk_map TEXT,
  error TEXT,
  last_access INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS convert_queue (
  movie_id INTEGER PRIMARY KEY,
  file_id INTEGER,
  requested_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  claimed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_convert_queue_state ON convert_queue(state, requested_at);
CREATE TABLE IF NOT EXISTS views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  movie_id INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  party_size INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_views_ts ON views(ts);
