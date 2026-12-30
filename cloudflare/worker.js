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
async function fetchCinemetaMeta(kind, imdb) {
  try {
    const r = await fetch(`https://v3-cinemeta.strem.io/meta/${kind}/${imdb}.json`, {
      headers: { accept: 'application/json', 'user-agent': UA },
    });
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.meta ? j.meta : null;
  } catch (e) { return null; }
}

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
      imdb,
      slug: `imdb-${meta.kind}-${imdb}`,
      title: String(meta.name).trim(),
      year: yearM ? Number(yearM[1]) : null,
      kind: meta.kind === 'series' ? 'series' : 'movie',
      poster: meta.poster || null,
    });
  }
  // Pull per-title metrics (Cinemeta search results carry no popularity/rating) for the top
  // movie + series candidates, then sort by popularity (ties keep relevance order).
  const topMovies = out.filter((x) => x.kind === 'movie').slice(0, 10);
  const topSeries = out.filter((x) => x.kind === 'series').slice(0, 6);
  const chosen = [...topMovies, ...topSeries];
  await Promise.all(chosen.map(async (item, idx) => {
    item._idx = idx;
    const meta = await fetchCinemetaMeta(item.kind, item.imdb);
    item.popularity = meta && typeof meta.popularity === 'number' ? meta.popularity : 0;
    item.rating = meta && meta.imdbRating ? (parseFloat(meta.imdbRating) || 0) : 0;
  }));
  chosen.sort((a, b) => (b.popularity - a.popularity) || (a._idx - b._idx));
  const chosenSet = new Set(chosen);
  return [...chosen, ...out.filter((x) => !chosenSet.has(x))];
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
     ON CONFLICT(movie_id) DO UPDATE SET title=excluded.title, year=excluded.year, last_access=excluded.last_access`
  ).bind(movie.id, movie.title, movie.year || null, state ? state.state : 'dispatching', state ? state.phase : 'dispatching', now, now).run();

  const fileInfo = file ? { header: file.header, quality: file.quality, size: file.size_text } : null;
  if (state && state.state === 'ready' && (state.total_chunks || 0) > 0) {
    return { status: 200, body: { cached: true, movieId: movie.id, fileId: file ? file.id : 0, file: fileInfo } };
  }
  const inflight = state && (state.state === 'converting' || state.state === 'dispatching') && now - (state.updated_at || 0) < 120000;
  const errCooldown = state && state.state === 'error' && now - (state.updated_at || 0) < 20000;
  if (!inflight && !errCooldown) {
    try {
      await dispatchConvert(env, movie.id, file ? file.id : 0);
    } catch (e) {
      const msg = String(e && e.message || e).slice(0, 300);
      await env.DB.prepare(
        `UPDATE cache_state SET state='error', phase='dispatch_failed', error=?, updated_at=? WHERE movie_id=?`
      ).bind(msg, now, movie.id).run();
      return { status: 502, body: { error: 'dispatch_failed', message: msg, movieId: movie.id } };
    }
    await env.DB.prepare(
      `UPDATE cache_state SET state='dispatching', phase='dispatching', error=NULL, updated_at=? WHERE movie_id=?`
    ).bind(now, movie.id).run();
  }
  return { status: 202, body: { cached: false, movieId: movie.id, fileId: file ? file.id : 0, file: fileInfo, status: await getState(env, movie.id) } };
}

// ── poster thumbnails: poster URL -> PNG (wsrv.nl resize) -> raw RGBA pixels ─────
// Roblox clients can't load arbitrary remote images, so the lobby paints the RGBA
// buffer into an EditableImage (no Roblox asset upload per title).
const POSTER_W = 64;
const POSTER_H = 96;
const posterMemCache = new Map();

async function inflateZlib(u8) {
  try {
    const ds = new DecompressionStream('deflate');
    const buf = await new Response(new Blob([u8]).stream().pipeThrough(ds)).arrayBuffer();
    return new Uint8Array(buf);
  } catch (e) {
    const ds = new DecompressionStream('deflate-raw');
    const buf = await new Response(new Blob([u8.subarray(2)]).stream().pipeThrough(ds)).arrayBuffer();
    return new Uint8Array(buf);
  }
}

async function decodePngToRgba(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let pos = 8, w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  let palette = null, trns = null;
  while (pos + 8 <= u8.length) {
    const len = dv.getUint32(pos);
    const type = String.fromCharCode(u8[pos + 4], u8[pos + 5], u8[pos + 6], u8[pos + 7]);
    const data = u8.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = dv.getUint32(pos + 8); h = dv.getUint32(pos + 12);
      bitDepth = u8[pos + 16]; colorType = u8[pos + 17];
      if (u8[pos + 20] !== 0) throw new Error('interlaced png unsupported');
    } else if (type === 'PLTE') palette = data.slice();
    else if (type === 'tRNS') trns = data.slice();
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || ![0, 2, 3, 6].includes(colorType)) throw new Error(`png format bit=${bitDepth} color=${colorType}`);
  let total = 0;
  for (const c of idat) total += c.length;
  const z = new Uint8Array(total);
  let off = 0;
  for (const c of idat) { z.set(c, off); off += c.length; }
  const raw = await inflateZlib(z);
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = w * bpp;
  const out = new Uint8Array(w * h * 4);
  let prev = new Uint8Array(stride), cur = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const base = y * (stride + 1);
    const f = raw[base];
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = raw[base + 1 + x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      } else if (f !== 0) throw new Error(`png filter ${f}`);
      cur[x] = v;
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (colorType === 6) {
        out[o] = cur[x * 4]; out[o + 1] = cur[x * 4 + 1]; out[o + 2] = cur[x * 4 + 2]; out[o + 3] = cur[x * 4 + 3];
      } else if (colorType === 2) {
        out[o] = cur[x * 3]; out[o + 1] = cur[x * 3 + 1]; out[o + 2] = cur[x * 3 + 2]; out[o + 3] = 255;
      } else if (colorType === 0) {
        const g = cur[x]; out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = 255;
      } else {
        const pi = cur[x] * 3;
        out[o] = palette[pi]; out[o + 1] = palette[pi + 1]; out[o + 2] = palette[pi + 2];
        out[o + 3] = trns && cur[x] < trns.length ? trns[cur[x]] : 255;
      }
    }
    const tmp = prev; prev = cur; cur = tmp;
  }
  return { w, h, rgba: out };
}

async function handlePoster(env, movieId) {
  const movie = await getMovie(env, movieId);
  if (!movie) return json({ error: 'movie_not_found' }, 404);
  const poster = (movie.poster || '').trim();
  if (!/^https?:\/\//i.test(poster)) return json({ error: 'no_poster' }, 404);
  const cacheUrl = `https://roblox-live-catalog.internal/poster/${movie.id}/${encodeURIComponent(poster).slice(-80)}`;
  try {
    const hit = await caches.default.match(cacheUrl);
    if (hit) return new Response(hit.body, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'cache-control': 'public, max-age=86400', 'x-poster-width': String(POSTER_W), 'x-poster-height': String(POSTER_H), 'access-control-allow-origin': '*' },
    });
  } catch (e) { /* cache api unavailable */ }
  const mem = posterMemCache.get(cacheUrl);
  let rgba = mem;
  if (!rgba) {
    const src = `https://images.weserv.nl/?url=${encodeURIComponent(poster)}&w=${POSTER_W}&h=${POSTER_H}&fit=cover&output=png`;
    const r = await fetch(src, { headers: { 'user-agent': UA } });
    if (!r.ok) return json({ error: 'poster_fetch_failed', status: r.status }, 502);
    const png = new Uint8Array(await r.arrayBuffer());
    const dec = await decodePngToRgba(png);
    if (dec.w !== POSTER_W || dec.h !== POSTER_H) return json({ error: 'poster_bad_size', w: dec.w, h: dec.h }, 502);
    rgba = dec.rgba;
    if (posterMemCache.size > 300) posterMemCache.clear();
    posterMemCache.set(cacheUrl, rgba);
  }
  const resp = new Response(rgba, {
    status: 200,
    headers: { 'content-type': 'application/octet-stream', 'cache-control': 'public, max-age=86400', 'x-poster-width': String(POSTER_W), 'x-poster-height': String(POSTER_H), 'access-control-allow-origin': '*' },
  });
  try { await caches.default.put(cacheUrl, resp.clone()); } catch (e) { /* ignore */ }
  return resp;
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
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const out = [];
  const seenIds = new Set();
  const seenKeys = new Set();
  let liveError = null;

  if (q.length >= 2) {
    // Cinemeta results sorted by popularity first, then D1 matches.
    let live = [];
    try { live = await searchCinemeta(q); } catch (e) { liveError = String(e && e.message || e); }
    live = live.slice(0, limit);
    if (live.length) {
      const now = Date.now();
      const slugs = live.map((i) => i.slug);
      const ph = slugs.map(() => '?').join(',');
      const sel = `SELECT id, slug, title, year, kind, poster FROM movies WHERE slug IN (${ph})`;
      let existing = (await env.DB.prepare(sel).bind(...slugs).all()).results || [];
      const bySlug = new Map(existing.map((r) => [r.slug, r]));
      const missing = live.filter((i) => !bySlug.has(i.slug));
      for (let i = 0; i < missing.length; i += 8) {
        const chunk = missing.slice(i, i + 8);
        const vals = chunk.map(() => '(?,?,?,?,?,?,?)').join(',');
        const binds = [];
        for (const it of chunk) binds.push(it.slug, it.title, it.year, it.kind, it.poster || null, '', now);
        try {
          await env.DB.prepare(`INSERT OR IGNORE INTO movies (slug, title, year, kind, poster, page_url, updated_at) VALUES ${vals}`).bind(...binds).run();
        } catch (e) { /* race */ }
      }
      if (missing.length) {
        existing = (await env.DB.prepare(sel).bind(...slugs).all()).results || [];
        bySlug.clear();
        for (const r of existing) bySlug.set(r.slug, r);
      }
      const ids = existing.map((r) => r.id);
      const counts = new Map();
      if (ids.length) {
        const iph = ids.map(() => '?').join(',');
        const crow = (await env.DB.prepare(`SELECT movie_id, COUNT(*) AS c FROM files WHERE movie_id IN (${iph}) GROUP BY movie_id`).bind(...ids).all()).results || [];
        for (const r of crow) counts.set(r.movie_id, r.c);
      }
      for (const item of live) {
        if (out.length >= limit) break;
        const row = bySlug.get(item.slug);
        if (!row) continue;
        const key = `${norm(row.title)}|${row.year || ''}`;
        if (seenIds.has(row.id) || seenKeys.has(key)) continue;
        out.push({ ...row, files: counts.get(row.id) || 0, popularity: item.popularity || 0, rating: item.rating || 0 });
        seenIds.add(row.id);
        seenKeys.add(key);
      }
    }
  }

  if (out.length < limit) {
    const like = `%${q.replace(/[%_]/g, '')}%`;
    const rows = q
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
    for (const r of rows) {
      if (out.length >= limit) break;
      const key = `${norm(r.title)}|${r.year || ''}`;
      if (seenIds.has(r.id) || seenKeys.has(key)) continue;
      out.push(r);
      seenIds.add(r.id);
      seenKeys.add(key);
    }
  }
  return json({ query: q, results: out.slice(0, limit), ...(liveError ? { liveError } : {}) });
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
  // A recorded failure is surfaced to the theater instead of triggering conversion storms.
  // Only an explicit /movie/:id/watch (user pressing Play again) redispatches.
  if (st && st.state === 'error') {
    return json({ error: 'conversion_failed', message: st.error || 'conversion failed' }, 404);
  }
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
  if (st && st.state === 'error') return json({ error: 'conversion_failed', message: st.error || 'conversion failed' }, 404);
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
  let tag = releaseTag(movieId, kind);
  let name = kind === 'v' ? `chunk_${pad5(idx)}.m1v` : `audio_${pad5(idx)}.v4a`;
  let range = null;
  if (st.chunk_map) {
    let map = null;
    try { map = JSON.parse(st.chunk_map); } catch (e) { map = null; }
    const ent = map && map[idx];
    if (!ent || ent.length < 5) return json({ error: 'bad_chunk_map' }, 502);
    tag = releaseTag(movieId, 'v');
    name = `bundle_${pad5(Number(ent[0]))}.bin`;
    range = kind === 'v'
      ? [Number(ent[1]), Number(ent[2])]
      : [Number(ent[3]), Number(ent[4])];
    if (!(range[1] > 0)) return json({ error: 'empty_chunk' }, 502);
  }
  const loc = `https://github.com/${env.GITHUB_REPO}/releases/download/${tag}/${name}`;
  if (url.searchParams.get('redir') === '1' && !range) {
    return new Response(null, { status: 302, headers: { location: loc, 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });
  }
  let assetUrl;
  try { assetUrl = await resolveAssetUrl(loc); } catch (e) {
    return json({ error: 'asset_unavailable', detail: String(e && e.message || e) }, 502);
  }
  const fetchHeaders = { 'user-agent': UA };
  if (range) fetchHeaders.range = `bytes=${range[0]}-${range[0] + range[1] - 1}`;
  const r = await fetch(assetUrl, { headers: fetchHeaders });
  if (!r.ok || !r.body) return json({ error: 'asset_unavailable', status: r.status }, 502);
  const headers = new Headers({
    'content-type': 'application/octet-stream',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'content-length': String(range ? range[1] : (r.headers.get('content-length') || '')),
  });
  if (!range) return new Response(r.body, { status: 200, headers });
  if (r.status === 206) return new Response(r.body, { status: 200, headers });
  // Defensive: if a CDN ignored Range, slice locally.
  const full = new Uint8Array(await r.arrayBuffer());
  const slice = full.subarray(range[0], range[0] + range[1]);
  return new Response(slice, { status: 200, headers });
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
  const reset = b.resetChunks === true;
  const row = {
    movie_id: movieId,
    title: movie.title,
    year: movie.year || null,
    state: complete ? 'ready' : state,
    phase: b.phase || (prev && prev.phase) || state,
    duration: reset ? null : (b.duration != null ? Number(b.duration) : (prev && prev.duration != null ? prev.duration : null)),
    total_chunks: reset ? null : (b.totalChunks != null ? Number(b.totalChunks) : (prev ? prev.total_chunks : null)),
    total_frames: reset ? null : (b.totalFrames != null ? Number(b.totalFrames) : (prev ? prev.total_frames : null)),
    chunks_ready: reset ? 0 : (b.chunksReady != null ? Number(b.chunksReady) : (prev ? prev.chunks_ready : 0)),
    audio_ready: reset ? 0 : (b.audioReady != null ? Number(b.audioReady) : (prev ? prev.audio_ready : 0)),
    chunk_map: reset ? null : (b.chunkMap != null ? JSON.stringify(b.chunkMap) : (prev ? prev.chunk_map : null)),
    error: b.error || null,
    last_access: now,
    updated_at: now,
  };
  await env.DB.prepare(
    `INSERT INTO cache_state (movie_id, title, year, state, phase, duration, total_chunks, total_frames, chunks_ready, audio_ready, chunk_map, error, last_access, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(movie_id) DO UPDATE SET title=excluded.title, year=excluded.year, state=excluded.state, phase=excluded.phase,
       duration=excluded.duration, total_chunks=excluded.total_chunks, total_frames=excluded.total_frames,
       chunks_ready=excluded.chunks_ready, audio_ready=excluded.audio_ready, chunk_map=excluded.chunk_map, error=excluded.error,
       last_access=excluded.last_access, updated_at=excluded.updated_at`
  ).bind(row.movie_id, row.title, row.year, row.state, row.phase, row.duration, row.total_chunks, row.total_frames, row.chunks_ready, row.audio_ready, row.chunk_map, row.error, row.last_access, row.updated_at).run();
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
        await env.DB.prepare("UPDATE cache_state SET state='expired', phase='expired', chunks_ready=0, audio_ready=0, chunk_map=NULL, updated_at=? WHERE movie_id=?").bind(now, movieId).run();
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

      mm = /^\/poster\/(\d+)\.rgba$/.exec(p);
      if (mm && m === 'GET') return handlePoster(env, Number(mm[1]));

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
