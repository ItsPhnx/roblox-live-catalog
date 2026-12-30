// language: JavaScript, runtime: Cloudflare Workers (D1, Cron, module worker), file: worker.js
// Control plane for the Roblox live movie catalog:
//   search (D1 + live 4khdhub fallback) -> /movie/:id/watch dispatches GitHub Actions converter
//   -> /live/:id/manifest.json synthetic MPEG-1 + V4A1 manifest from D1 progress
//   -> /live/:id/chunk_N.m1v & /audio_N.v4a 302 to GitHub Release assets
//   cron sweeper deletes release assets of movies idle longer than IDLE_TTL_SEC (default 300s).

const ORIGIN_4K = 'https://4khdhub.lol';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const WIDTH = 1088, HEIGHT = 608, FPS = 24, CHUNK_SEC = 10, GOP = 60;
const FPC = FPS * CHUNK_SEC;

const pad5 = (n) => String(n).padStart(5, '0');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (obj, code = 200) => new Response(JSON.stringify(obj), {
  status: code,
  headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' },
});
const decodeEntities = (s) => s.replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&#039;/g, "'").replace(/&#8217;/g, "'").replace(/&#8211;/g, '-');
const stripTags = (s) => decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const parseYear = (title) => {
  const m = /\((19|20)\d{2}\)|\b(19|20)\d{2}\b/.exec(title || '');
  return m ? parseInt((m[0] || '').replace(/[^\d]/g, ''), 10) : null;
};
const sizeToBytes = (text) => {
  if (!text) return null;
  const m = /([\d.]+)\s*(TB|GB|MB|KB)/i.exec(text);
  if (!m) return null;
  const mult = { TB: 1024 ** 4, GB: 1024 ** 3, MB: 1024 ** 2, KB: 1024 }[m[2].toUpperCase()];
  return Math.round(parseFloat(m[1]) * mult);
};
const qualityOf = (header) => {
  if (/2160p|4K|UHD/i.test(header)) return '2160p';
  if (/1440p/i.test(header)) return '1440p';
  if (/1080p/i.test(header)) return '1080p';
  if (/720p/i.test(header)) return '720p';
  if (/480p/i.test(header)) return '480p';
  return '';
};

async function httpGet(url) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: {
      'user-agent': UA,
      'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
    },
  });
  return { status: res.status, url: res.url, text: await res.text() };
}

// 4khdhub blocks Cloudflare Worker egress (CF error 1106), so live search uses Cinemeta
// (keyless Stremio metadata: IMDb id, name, year, poster). The Action converter resolves the
// actual 4khdhub page + files when a movie is watched.
async function searchCinemeta(query) {
  const q = encodeURIComponent(query);
  const urls = [
    ['movie', `https://v3-cinemeta.strem.io/catalog/movie/top/search=${q}.json`],
    ['series', `https://v3-cinemeta.strem.io/catalog/series/top/search=${q}.json`],
  ];
  const out = [];
  const errs = [];
  const results = await Promise.all(urls.map(async ([kind, u]) => {
    try {
      const r = await fetch(u, { headers: { accept: 'application/json', 'user-agent': UA } });
      if (!r.ok) { errs.push(`${kind}:${r.status}`); return []; }
      const j = await r.json();
      return (j.metas || []).map((m) => ({ kind, ...m }));
    } catch (e) { errs.push(`${kind}:${String(e && e.message || e)}`); return []; }
  }));
  if (!results.some((a) => a.length) && errs.length) throw new Error(`cinemeta ${errs.join(' | ')}`);
  const seen = new Set();
  for (const meta of results.flat()) {
    if (!meta || !meta.id || !meta.name) continue;
    const imdb = String(meta.imdb_id || meta.id);
    const key = `${meta.kind}:${imdb}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const yearM = /(\d{4})/.exec(String(meta.releaseInfo || ''));
    out.push({
      slug: `imdb-${meta.kind}-${imdb}`,
      title: String(meta.name).trim(),
      year: yearM ? Number(yearM[1]) : null,
      kind: meta.kind === 'series' ? 'series' : 'movie',
      poster: meta.poster || null,
    });
  }
  return out;
}

function parseMoviePage(html) {
  const out = [];
  const items = html.split(/<div class="download-item\b/).slice(1);
  for (const raw of items) {
    const block = raw.split(/<!--\s*File\b|<!--\s*\/?File\b|<!--\s*File \d+/)[0];
    const header = /class="download-header[\s\S]*?<div[^>]*>([\s\S]*?)<\/div>/.exec(block);
    const title = header ? stripTags(header[1]) : '';
    const sizeMatch = /([\d.]+\s*(?:GB|MB|TB))/i.exec(block);
    const fileTitleM = /class="file-title"[^>]*>([^<]+)</.exec(block);
    const links = [...block.matchAll(/href="(https:\/\/greenmotors\.club\/\?id=[^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].map((x) => ({
      label: stripTags(x[2]), url: x[1],
    }));
    const hubcloud = links.find((l) => /hubcloud/i.test(l.label));
    const hubdrive = links.find((l) => /hubdrive/i.test(l.label));
    if (!hubcloud) continue;
    out.push({
      header: title,
      file: fileTitleM ? decodeEntities(fileTitleM[1]).trim() : '',
      size: sizeMatch ? sizeMatch[1].replace(/\s+/g, ' ') : '',
      hubcloudUrl: hubcloud.url,
      hubdriveUrl: hubdrive ? hubdrive.url : null,
    });
  }
  return out;
}

// ── GitHub API ───────────────────────────────────────────────────────────────
function gh(env, path, init = {}) {
  return fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'roblox-live-catalog-worker',
      'x-github-api-version': '2022-11-28',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
}

const releaseTag = (movieId, kind) => `live-${movieId}-${kind}`;

async function deleteRelease(env, movieId, kind) {
  const tag = releaseTag(movieId, kind);
  const res = await gh(env, `/repos/${env.GITHUB_REPO}/releases/tags/${encodeURIComponent(tag)}`);
  if (res.status === 404) return false;
  if (!res.ok) return false;
  const rel = await res.json();
  const del = await gh(env, `/repos/${env.GITHUB_REPO}/releases/${rel.id}`, { method: 'DELETE' });
  return del.ok || del.status === 404;
}

async function dispatchConvert(env, movieId, fileId) {
  const res = await gh(env, `/repos/${env.GITHUB_REPO}/actions/workflows/convert.yml/dispatches`, {
    method: 'POST',
    body: JSON.stringify({ ref: env.GITHUB_REF || 'main', inputs: { movieId: String(movieId), fileId: String(fileId) } }),
  });
  if (!res.ok) throw new Error(`dispatch ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

// ── DB helpers ───────────────────────────────────────────────────────────────
async function getMovie(env, id) {
  return env.DB.prepare('SELECT * FROM movies WHERE id = ?').bind(id).first();
}

async function getState(env, movieId) {
  return env.DB.prepare('SELECT * FROM cache_state WHERE movie_id = ?').bind(movieId).first();
}

async function ensureFiles(env, movie) {
  let files = (await env.DB.prepare('SELECT * FROM files WHERE movie_id = ?').bind(movie.id).all()).results || [];
  if (files.length) return files;
  // Only crawl 4khdhub from the Worker for rows that already carry a real 4khdhub page URL;
  // Cinemeta-sourced rows are resolved by the GitHub Action (Worker egress is blocked there).
  const pageUrl = movie.page_url || '';
  if (!/^https?:\/\/(www\.)?4khdhub\./i.test(pageUrl)) return files;
  let r;
  try { r = await httpGet(pageUrl); } catch (e) { return files; }
  if (r.status !== 200) return files;
  const parsed = parseMoviePage(r.text);
  const now = Date.now();
  for (const f of parsed) {
    try {
      await env.DB.prepare(
        `INSERT INTO files (movie_id, header, filename, size_text, size_bytes, quality, hubcloud_url, hubdrive_url, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(hubcloud_url) DO UPDATE SET movie_id=excluded.movie_id, header=excluded.header,
           filename=excluded.filename, size_text=excluded.size_text, size_bytes=excluded.size_bytes, quality=excluded.quality`
      ).bind(movie.id, f.header || '', f.file || null, f.size || null, sizeToBytes(f.size), qualityOf(f.header || f.file || ''), f.hubcloudUrl, f.hubdriveUrl || null, now).run();
    } catch (e) { /* ignore duplicate races */ }
  }
  return (await env.DB.prepare('SELECT * FROM files WHERE movie_id = ?').bind(movie.id).all()).results || [];
}

function orderedFiles(files, wantId) {
  const order = ['1080p', '720p', '2160p', '1440p', '480p', ''];
  const out = [];
  if (wantId) {
    const exact = files.find((f) => Number(f.id) === Number(wantId));
    if (exact) out.push(exact);
  }
  for (const q of order) {
    const cands = files.filter((f) => (f.quality || '') === q && !out.includes(f));
    cands.sort((a, b) => (a.size_bytes || Infinity) - (b.size_bytes || Infinity) || a.id - b.id);
    out.push(...cands);
  }
  for (const f of files) if (!out.includes(f)) out.push(f);
  return out;
}

function pickFile(files, wantId) {
  return orderedFiles(files, wantId)[0] || null;
}

async function touch(env, movieId, state, force = false) {
  const now = Date.now();
  if (force || !state || !state.last_access || now - state.last_access > 30000) {
    await env.DB.prepare('UPDATE cache_state SET last_access = ? WHERE movie_id = ?').bind(now, movieId).run();
  }
}

async function startWatch(env, movie, file, partySize = 1) {
  const now = Date.now();
  try {
    await env.DB.prepare('INSERT INTO views (movie_id, ts, party_size) VALUES (?,?,?)').bind(movie.id, now, partySize).run();
  } catch (e) { /* non-fatal */ }
  const state = await getState(env, movie.id);
  await env.DB.prepare(
    `INSERT INTO cache_state (movie_id, title, year, state, phase, last_access, updated_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(movie_id) DO UPDATE SET title=excluded.title, year=excluded.year,
       last_access=excluded.last_access, updated_at=excluded.updated_at`
  ).bind(movie.id, movie.title, movie.year || null, state ? state.state : 'dispatching', state ? state.phase : 'dispatching', now, now).run();

  const fileInfo = file ? { header: file.header, quality: file.quality, size: file.size_text } : null;
  if (state && state.state === 'ready' && (state.total_chunks || 0) > 0) {
    return { status: 200, body: { cached: true, movieId: movie.id, fileId: file ? file.id : 0, file: fileInfo } };
  }
  const inflight = state && (state.state === 'converting' || state.state === 'dispatching') && now - (state.updated_at || 0) < 120000;
  if (!inflight) {
    await dispatchConvert(env, movie.id, file ? file.id : 0);
    await env.DB.prepare(
      `UPDATE cache_state SET state='dispatching', phase='dispatching', error=NULL, updated_at=? WHERE movie_id=?`
    ).bind(now, movie.id).run();
  }
  return { status: 202, body: { cached: false, movieId: movie.id, fileId: file ? file.id : 0, file: fileInfo, status: await getState(env, movie.id) } };
}

// ── synthetic manifest (VideoClient/VideoServer compatible) ──────────────────
function buildManifest(movie, st) {
  const dur = Number(st.duration || 0);
  const fps = FPS, cs = CHUNK_SEC;
  const totalFrames = Math.max(1, st.total_frames ? Number(st.total_frames) : Math.round(dur * fps));
  const totalChunks = Math.max(1, Math.ceil(totalFrames / FPC));
  const chunks = [];
  for (let i = 0; i < totalChunks; i++) {
    const startFrame = i * FPC;
    const endFrame = Math.min(totalFrames - 1, startFrame + FPC - 1);
    chunks.push({
      file: `chunk_${pad5(i)}.m1v`,
      audioFile: `audio_${pad5(i)}.v4a`,
      startFrame,
      endFrame,
    });
  }
  return {
    version: 3, codec: 'mpeg1', compression: 'mpeg1',
    width: WIDTH, height: HEIGHT, fps,
    chunkSeconds: cs, gopFrames: GOP,
    totalFrames, totalChunks,
    duration: dur,
    audioFormat: 'V4A1', audioCodec: 'v4_pro_dac', v4AudioVersion: 1,
    movieId: movie.id, title: movie.title || st.title || '',
    complete: st.state === 'ready' && (st.chunks_ready || 0) >= totalChunks,
    chunks,
  };
}

// ── HTTP handlers ────────────────────────────────────────────────────────────
async function handleSearch(env, url) {
  const q = (url.searchParams.get('q') || '').trim();
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 25) || 25));
  const like = `%${q.replace(/[%_]/g, '')}%`;
  let rows = q
    ? ((await env.DB.prepare(
        `SELECT m.id, m.slug, m.title, m.year, m.kind, m.poster,
           (SELECT COUNT(*) FROM files f WHERE f.movie_id = m.id) AS files
         FROM movies m WHERE m.title LIKE ? COLLATE NOCASE OR m.slug LIKE ? COLLATE NOCASE
         ORDER BY (m.year IS NULL), m.year DESC, m.updated_at DESC LIMIT ?`
      ).bind(like, like, limit).all()).results || [])
    : ((await env.DB.prepare(
        `SELECT m.id, m.slug, m.title, m.year, m.kind, m.poster,
           (SELECT COUNT(*) FROM files f WHERE f.movie_id = m.id) AS files
         FROM movies m ORDER BY m.id LIMIT ?`
      ).bind(limit).all()).results || []);

  let liveError = null;
  if (q.length >= 2 && rows.length < 5) {
    try {
      const live = await searchCinemeta(q);
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      for (const item of live) {
        if (rows.length >= limit) break;
        if (rows.some((r) => norm(r.title) === norm(item.title) && (r.year || null) === (item.year || null))) continue;
        let row = await env.DB.prepare('SELECT id, slug, title, year, kind, poster FROM movies WHERE slug = ? LIMIT 1').bind(item.slug).first();
        if (!row) {
          try {
            await env.DB.prepare('INSERT OR IGNORE INTO movies (slug, title, year, kind, poster, page_url, updated_at) VALUES (?,?,?,?,?,?,?)')
              .bind(item.slug, item.title, item.year, item.kind, item.poster || null, '', Date.now()).run();
          } catch (e) { /* race */ }
          row = await env.DB.prepare('SELECT id, slug, title, year, kind, poster FROM movies WHERE slug = ? LIMIT 1').bind(item.slug).first();
        }
        if (row && !rows.some((r) => r.id === row.id)) {
          const fc = await env.DB.prepare('SELECT COUNT(*) AS c FROM files WHERE movie_id = ?').bind(row.id).first();
          rows.push({ ...row, files: fc ? fc.c : 0 });
        }
      }
    } catch (e) { liveError = String(e && e.message || e); }
  }
  return json({ query: q, results: rows.slice(0, limit), ...(liveError ? { liveError } : {}) });
}

async function handleWatch(env, request, movieId) {
  const movie = await getMovie(env, movieId);
  if (!movie) return json({ error: 'movie_not_found' }, 404);
  let body = {};
  try { body = await request.json(); } catch {}
  const files = await ensureFiles(env, movie);
  const file = pickFile(files, body.fileId);
  const r = await startWatch(env, movie, file, Number(body.partySize) || 1);
  return json(r.body, r.status);
}

async function handleManifest(env, movieId) {
  const movie = await getMovie(env, movieId);
  if (!movie) return json({ error: 'movie_not_found' }, 404);
  let st = await getState(env, movieId);
  const needsStart = !st || (st.state !== 'ready' && st.state !== 'converting' && st.state !== 'dispatching') || (st.state === 'expired');
  if (needsStart) {
    const files = await ensureFiles(env, movie);
    const file = pickFile(files);
    await startWatch(env, movie, file, 1);
  } else {
    await touch(env, movieId, st);
  }
  const waitMs = Number(env.LIVE_SYNC_WAIT_MS || 28000);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    st = await getState(env, movieId);
    if (st && st.duration && (st.chunks_ready || 0) >= 1 && (st.audio_ready || 0) >= 1) break;
    if (st && st.state === 'ready') break;
    if (st && st.state === 'error') break;
    await sleep(300);
  }
  st = await getState(env, movieId);
  if (!st || !st.duration) return json({ error: 'manifest_not_ready', state: st ? st.state : 'idle' }, 404);
  return json(buildManifest(movie, st));
}

// Resolved signed release-asset URLs (github.com -> objects.githubusercontent.com), kept briefly.
const assetUrlCache = new Map();

async function resolveAssetUrl(loc) {
  const hit = assetUrlCache.get(loc);
  if (hit && Date.now() < hit.exp) return hit.url;
  const r = await fetch(loc, { headers: { 'user-agent': UA }, redirect: 'follow' });
  if (!r.ok || !r.body) {
    if (r.body) { try { await r.body.cancel(); } catch {} }
    throw new Error(`asset http ${r.status}`);
  }
  const url = r.url || loc;
  try { await r.body.cancel(); } catch {}
  assetUrlCache.set(loc, { url, exp: Date.now() + 8 * 60 * 1000 });
  return url;
}

// Serves chunk bytes through the Worker (Roblox HttpService never has to follow GitHub's 302s).
// ?redir=1 returns the raw 302 instead.
async function handleFile(env, url, movieId, kind, idx) {
  if (!Number.isInteger(idx) || idx < 0) return json({ error: 'bad_chunk' }, 400);
  let st = await getState(env, movieId);
  if (!st) return json({ error: 'not_started' }, 404);
  const countField = kind === 'v' ? 'chunks_ready' : 'audio_ready';
  const waitMs = Number(env.LIVE_FILE_WAIT_MS || 8000);
  const deadline = Date.now() + waitMs;
  while ((st[countField] || 0) <= idx) {
    if (st.state === 'error' || st.state === 'expired') return json({ error: kind === 'v' ? 'chunk_not_ready' : 'audio_not_ready', state: st.state }, 404);
    if (Date.now() >= deadline) return json({ error: kind === 'v' ? 'chunk_not_ready' : 'audio_not_ready', chunk: idx, ready: st[countField] || 0 }, 404);
    await sleep(250);
    st = await getState(env, movieId);
  }
  await touch(env, movieId, st);
  const tag = releaseTag(movieId, kind);
  const name = kind === 'v' ? `chunk_${pad5(idx)}.m1v` : `audio_${pad5(idx)}.v4a`;
  const loc = `https://github.com/${env.GITHUB_REPO}/releases/download/${tag}/${name}`;
  if (url.searchParams.get('redir') === '1') {
    return new Response(null, { status: 302, headers: { location: loc, 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });
  }
  let assetUrl;
  try { assetUrl = await resolveAssetUrl(loc); } catch (e) {
    return json({ error: 'asset_unavailable', detail: String(e && e.message || e) }, 502);
  }
  const r = await fetch(assetUrl, { headers: { 'user-agent': UA } });
  if (!r.ok || !r.body) return json({ error: 'asset_unavailable', status: r.status }, 502);
  const headers = new Headers({
    'content-type': 'application/octet-stream',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  const len = r.headers.get('content-length');
  if (len) headers.set('content-length', len);
  return new Response(r.body, { status: 200, headers });
}

async function handleProgress(env, request) {
  const key = request.headers.get('x-internal-key') || '';
  if (!env.INTERNAL_KEY || key !== env.INTERNAL_KEY) return json({ error: 'forbidden' }, 403);
  let b = {};
  try { b = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
  const movieId = Number(b.movieId);
  const movie = await getMovie(env, movieId);
  if (!movie) return json({ error: 'movie_not_found' }, 404);
  const now = Date.now();
  const prev = await getState(env, movieId);
  const state = b.state || (prev && prev.state) || 'converting';
  const complete = !!b.complete || state === 'ready';
  const row = {
    movie_id: movieId,
    title: movie.title,
    year: movie.year || null,
    state: complete ? 'ready' : state,
    phase: b.phase || (prev && prev.phase) || state,
    duration: b.duration != null ? Number(b.duration) : (prev && prev.duration != null ? prev.duration : null),
    total_chunks: b.totalChunks != null ? Number(b.totalChunks) : (prev ? prev.total_chunks : null),
    total_frames: b.totalFrames != null ? Number(b.totalFrames) : (prev ? prev.total_frames : null),
    chunks_ready: b.chunksReady != null ? Number(b.chunksReady) : (complete ? (prev ? prev.chunks_ready : 0) : (prev ? prev.chunks_ready : 0)),
    audio_ready: b.audioReady != null ? Number(b.audioReady) : (prev ? prev.audio_ready : 0),
    error: b.error || null,
    last_access: now,
    updated_at: now,
  };
  await env.DB.prepare(
    `INSERT INTO cache_state (movie_id, title, year, state, phase, duration, total_chunks, total_frames, chunks_ready, audio_ready, error, last_access, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(movie_id) DO UPDATE SET title=excluded.title, year=excluded.year, state=excluded.state, phase=excluded.phase,
       duration=excluded.duration, total_chunks=excluded.total_chunks, total_frames=excluded.total_frames,
       chunks_ready=excluded.chunks_ready, audio_ready=excluded.audio_ready, error=excluded.error,
       last_access=excluded.last_access, updated_at=excluded.updated_at`
  ).bind(row.movie_id, row.title, row.year, row.state, row.phase, row.duration, row.total_chunks, row.total_frames, row.chunks_ready, row.audio_ready, row.error, row.last_access, row.updated_at).run();
  return json({ ok: true, state: row.state, chunksReady: row.chunks_ready, audioReady: row.audio_ready });
}

async function handleJob(env, url, movieId) {
  const key = url.searchParams.get('key') || '';
  if (!env.INTERNAL_KEY || key !== env.INTERNAL_KEY) return json({ error: 'forbidden' }, 403);
  const movie = await getMovie(env, movieId);
  if (!movie) return json({ error: 'movie_not_found' }, 404);
  const files = await ensureFiles(env, movie);
  const ordered = orderedFiles(files, url.searchParams.get('fileId'));
  const file = ordered[0] || null;
  return json({
    movieId: movie.id, title: movie.title, year: movie.year || null, slug: movie.slug || null, page_url: movie.page_url || null,
    fileId: file ? file.id : 0, hubcloud_url: file ? file.hubcloud_url : null,
    header: file ? file.header : null, size: file ? file.size_text : null,
    candidates: ordered.map((f) => ({ id: f.id, header: f.header, size: f.size_text, quality: f.quality, hubcloud_url: f.hubcloud_url })),
  });
}

// Action calls this after resolving a Cinemeta movie against 4khdhub: persists the real page
// URL / poster / file list and returns the worker-picked file row (with hubcloud_url).
async function handleResolve(env, request) {
  const key = request.headers.get('x-internal-key') || '';
  if (!env.INTERNAL_KEY || key !== env.INTERNAL_KEY) return json({ error: 'forbidden' }, 403);
  let b = {};
  try { b = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
  const movieId = Number(b.movieId);
  const movie = await getMovie(env, movieId);
  if (!movie) return json({ error: 'movie_not_found' }, 404);
  const now = Date.now();
  if (b.pageUrl || b.poster || b.title) {
    await env.DB.prepare('UPDATE movies SET page_url = COALESCE(?, page_url), poster = COALESCE(?, poster), title = COALESCE(?, title), year = COALESCE(?, year), updated_at = ? WHERE id = ?')
      .bind(b.pageUrl || null, b.poster || null, b.title || null, b.year || null, now, movieId).run();
  }
  for (const f of Array.isArray(b.files) ? b.files : []) {
    if (!f || !f.hubcloudUrl) continue;
    const header = f.header || '';
    try {
      await env.DB.prepare(
        `INSERT INTO files (movie_id, header, filename, size_text, size_bytes, quality, hubcloud_url, hubdrive_url, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(hubcloud_url) DO UPDATE SET movie_id=excluded.movie_id, header=excluded.header,
           filename=excluded.filename, size_text=excluded.size_text, size_bytes=excluded.size_bytes, quality=excluded.quality`
      ).bind(movieId, header, f.file || null, f.size || null, sizeToBytes(f.size), qualityOf(header || f.file || ''), f.hubcloudUrl, f.hubdriveUrl || null, now).run();
    } catch (e) { /* duplicate race */ }
  }
  const fresh = await getMovie(env, movieId);
  const files = (await env.DB.prepare('SELECT * FROM files WHERE movie_id = ?').bind(movieId).all()).results || [];
  const ordered = orderedFiles(files);
  const file = ordered[0] || null;
  return json({
    movieId, title: fresh.title, year: fresh.year || null, page_url: fresh.page_url || null, poster: fresh.poster || null,
    fileId: file ? file.id : 0, hubcloud_url: file ? file.hubcloud_url : null,
    header: file ? file.header : null, size: file ? file.size_text : null,
    candidates: ordered.map((f) => ({ id: f.id, header: f.header, size: f.size_text, quality: f.quality, hubcloud_url: f.hubcloud_url })),
  });
}

async function handleCache(env) {
  const entries = (await env.DB.prepare('SELECT * FROM cache_state ORDER BY updated_at DESC LIMIT 100').all()).results || [];
  return json({ idleTtlSec: Number(env.IDLE_TTL_SEC || 300), entries });
}

// ── cron sweeper: delete release assets of movies idle > IDLE_TTL_SEC ────────
async function sweep(env, ttlSecOverride, onlyMovieId) {
  const now = Date.now();
  const idleMs = (ttlSecOverride != null ? Number(ttlSecOverride) : Number(env.IDLE_TTL_SEC || 300)) * 1000;
  const rows = (await env.DB.prepare('SELECT * FROM cache_state').all()).results || [];
  const log = [];
  for (const st of rows) {
    const movieId = st.movie_id;
    if (onlyMovieId && Number(movieId) !== Number(onlyMovieId)) continue;
    try {
      if ((st.state === 'converting' || st.state === 'dispatching') && now - (st.updated_at || 0) > 90 * 60 * 1000) {
        await env.DB.prepare("UPDATE cache_state SET state='error', phase='error', error='stale job', updated_at=? WHERE movie_id=?").bind(now, movieId).run();
        log.push({ movieId, action: 'stale-error' });
        continue;
      }
      if (st.state === 'ready' && st.last_access && now - st.last_access > idleMs) {
        const dv = await deleteRelease(env, movieId, 'v');
        const da = await deleteRelease(env, movieId, 'a');
        await env.DB.prepare("UPDATE cache_state SET state='expired', phase='expired', chunks_ready=0, audio_ready=0, updated_at=? WHERE movie_id=?").bind(now, movieId).run();
        log.push({ movieId, action: 'expired', deletedV: dv, deletedA: da, idleSec: Math.round((now - st.last_access) / 1000) });
      }
    } catch (e) {
      log.push({ movieId, error: String(e.message || e) });
    }
  }
  if (log.length) console.log('[sweep]', JSON.stringify(log));
  return log;
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const p = url.pathname.replace(/\/+$/, '') || '/';
      const m = request.method;
      if (m === 'OPTIONS') {
        return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type,x-internal-key' } });
      }
      if (p === '/health' && m === 'GET') {
        const cnt = await env.DB.prepare('SELECT (SELECT COUNT(*) FROM movies) AS movies, (SELECT COUNT(*) FROM files) AS files').first();
        return json({ ok: true, service: 'roblox-live-catalog', repo: env.GITHUB_REPO, db: cnt, time: Date.now() });
      }
      if (p === '/search' && m === 'GET') return handleSearch(env, url);
      if (p === '/cache' && m === 'GET') return handleCache(env);

      let mm = /^\/movie\/(\d+)\/watch$/.exec(p);
      if (mm && m === 'POST') return handleWatch(env, request, Number(mm[1]));

      mm = /^\/movie\/(\d+)\/status$/.exec(p);
      if (mm && m === 'GET') {
        const st = await getState(env, Number(mm[1]));
        return json(st || { movie_id: Number(mm[1]), state: 'idle', chunks_ready: 0, audio_ready: 0 });
      }

      mm = /^\/live\/(\d+)\/manifest\.json$/.exec(p);
      if (mm && m === 'GET') return handleManifest(env, Number(mm[1]));

      mm = /^\/live\/(\d+)\/chunk_(\d+)\.m1v$/.exec(p);
      if (mm && m === 'GET') return handleFile(env, url, Number(mm[1]), 'v', Number(mm[2]));

      mm = /^\/live\/(\d+)\/audio_(\d+)\.v4a$/.exec(p);
      if (mm && m === 'GET') return handleFile(env, url, Number(mm[1]), 'a', Number(mm[2]));

      if (p === '/internal/probe' && m === 'GET') {
        const key = url.searchParams.get('key') || '';
        if (!env.INTERNAL_KEY || key !== env.INTERNAL_KEY) return json({ error: 'forbidden' }, 403);
        const target = url.searchParams.get('url') || '';
        if (!/^https?:\/\//.test(target)) return json({ error: 'bad_url' }, 400);
        try {
          const r = await httpGet(target);
          return json({ status: r.status, url: r.url, len: r.text.length, snippet: r.text.slice(0, 300) });
        } catch (e) {
          return json({ error: String(e && e.message || e) }, 502);
        }
      }

      if (p === '/internal/progress' && m === 'POST') return handleProgress(env, request);
      if (p === '/internal/resolve' && m === 'POST') return handleResolve(env, request);

      mm = /^\/internal\/job\/(\d+)$/.exec(p);
      if (mm && m === 'GET') return handleJob(env, url, Number(mm[1]));

      if (p === '/internal/sweep' && m === 'POST') {
        const key = request.headers.get('x-internal-key') || '';
        if (!env.INTERNAL_KEY || key !== env.INTERNAL_KEY) return json({ error: 'forbidden' }, 403);
        const ttl = url.searchParams.get('ttl');
        const movie = url.searchParams.get('movie');
        return json({ ok: true, log: await sweep(env, ttl != null ? Number(ttl) : undefined, movie != null ? Number(movie) : undefined) });
      }

      return json({ error: 'not_found', path: p }, 404);
    } catch (e) {
      return json({ error: 'internal', message: String(e && e.message || e) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(sweep(env));
  },
};
