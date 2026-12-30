// language: JavaScript, runtime: Node 24 (global fetch, child_process), file: converter/action_convert.js
// GitHub Actions converter: resolves a movie's TBOX stream, encodes MPEG-1 1088x608 10s chunks +
// V4A1 audio chunks, uploads them to GitHub Release assets (live-<id>-v / live-<id>-a) and reports
// progress to the Cloudflare Worker control plane. Progress counts only advance after upload succeeds.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const S = require('./stream.js');
const R = require('./resolver.js');

const HUB = (process.env.HUB_URL || '').replace(/\/+$/, '');
const INTERNAL_KEY = process.env.INTERNAL_KEY || '';
const MOVIE_ID = Number(process.env.MOVIE_ID || 0);
const FILE_ID = process.env.FILE_ID ? Number(process.env.FILE_ID) : 0;
const GH_TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const GH_REPO = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const FFPROBE = process.env.FFPROBE || 'ffprobe';
const PYTHON = process.env.PYTHON || 'python3';
const W = 1088, H = 608, FPS = 24, CS = 10, GOP = 60, VBIT = '1800k', MAXRATE = '2600k';
const AUDIO_CONC = Number(process.env.AUDIO_CONCURRENCY || 4);
const BUNDLE_SIZE = Math.max(1, Number(process.env.BUNDLE_CHUNKS || 4));
const OUT = path.resolve(process.env.OUT_DIR || 'out');
const P = { chunks: path.join(OUT, 'chunks'), wav: path.join(OUT, 'wav'), audio: path.join(OUT, 'audio'), bundles: path.join(OUT, 'bundles'), head: path.join(OUT, 'head.mkv') };
const pad5 = (n) => String(n).padStart(5, '0');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Worker progress channel ──────────────────────────────────────────────────
let lastProgressAt = 0;
async function progress(patch, { force = false, retries = 3 } = {}) {
  const now = Date.now();
  if (!force && now - lastProgressAt < 1500) return;
  lastProgressAt = now;
  const body = JSON.stringify({ movieId: MOVIE_ID, ...patch });
  for (let i = 0; i < retries; i++) {
    try {
      const r = await fetch(`${HUB}/internal/progress`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-key': INTERNAL_KEY },
        body,
        signal: AbortSignal.timeout(20000),
      });
      if (r.ok) return true;
    } catch (e) { /* retry */ }
    await sleep(1000 * (i + 1));
  }
  console.error('[progress] failed', patch.phase || patch.state || '');
  return false;
}

// ── GitHub API helpers ───────────────────────────────────────────────────────
function ghHeaders(extra = {}) {
  return {
    authorization: `Bearer ${GH_TOKEN}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'roblox-live-catalog-converter',
    'x-github-api-version': '2022-11-28',
    ...extra,
  };
}

async function ensureRelease(tag, name) {
  const existing = await fetch(`https://api.github.com/repos/${GH_REPO}/releases/tags/${encodeURIComponent(tag)}`, { headers: ghHeaders() });
  if (existing.ok) {
    const j = await existing.json();
    const del = await fetch(`https://api.github.com/repos/${GH_REPO}/releases/${j.id}`, { method: 'DELETE', headers: ghHeaders() });
    if (!del.ok && del.status !== 404) throw new Error(`delete old release ${tag}: ${del.status}`);
  } else if (existing.status !== 404) {
    throw new Error(`lookup release ${tag}: ${existing.status} ${await existing.text()}`);
  }
  // delete stale tag ref if present (JIT: GitHub removes release-created tags with the release, but be safe)
  try { await fetch(`https://api.github.com/repos/${GH_REPO}/git/refs/tags/${encodeURIComponent(tag)}`, { method: 'DELETE', headers: ghHeaders() }); } catch {}
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/releases`, {
    method: 'POST',
    headers: ghHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ tag_name: tag, name, draft: false, prerelease: true, make_latest: 'false' }),
  });
  if (!r.ok) throw new Error(`create release ${tag}: ${r.status} ${(await r.text()).slice(0, 300)}`);
  return await r.json();
}

async function uploadAsset(uploadUrlBase, filePath, name) {
  const url = uploadUrlBase.replace('{?name,label}', `?name=${encodeURIComponent(name)}`);
  const buf = fs.readFileSync(filePath);
  let lastErr = '';
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const r = await fetch(url, {
        method: 'PUT',
        headers: ghHeaders({ 'content-type': 'application/octet-stream', 'content-length': String(buf.length) }),
        body: buf,
        signal: AbortSignal.timeout(120000),
      });
      if (r.ok) return await r.json();
      lastErr = `${r.status} ${(await r.text()).slice(0, 200)}`;
      const retryAfter = Number(r.headers.get('retry-after') || 0);
      if (r.status === 429 || r.status >= 500 || r.status === 408 || r.status === 403) {
        // 403 here is usually an installation-token rate limit; back off and retry
        await sleep(Math.min(30000, Math.max(1500 * (attempt + 1), retryAfter * 1000)));
        continue;
      }
      throw new Error(`upload ${name}: ${lastErr}`);
    } catch (e) {
      lastErr = e.message;
      if (/^upload /.test(e.message)) throw e;
      await sleep(Math.min(30000, 1500 * (attempt + 1)));
    }
  }
  throw new Error(`upload ${name} failed: ${lastErr}`);
}

function run(cmd, args, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} reject(new Error(`${path.basename(cmd)} timeout`)); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ out, err }); else reject(new Error(`${path.basename(cmd)} exit ${code}: ${err.slice(-500)}`));
    });
  });
}

async function probeHead(headMkvPath) {
  const { out } = await run(FFPROBE, ['-v', 'error', '-show_entries',
    'stream=index,codec_type,codec_name,width,height:stream_tags=language,title:format=format_name,duration', '-of', 'json', headMkvPath], { timeoutMs: 30000 });
  const j = JSON.parse(out);
  const streams = j.streams || [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audios = streams.filter((s) => s.codec_type === 'audio');
  let audioOrd = 0;
  if (audios.length) {
    const engIdx = audios.findIndex((s) => ((s.tags || {}).language || '').toLowerCase() === 'eng' || /english/i.test((s.tags || {}).title || ''));
    audioOrd = engIdx >= 0 ? engIdx : 0;
  }
  return { video, audioOrdinal: audioOrd, duration: Number((j.format || {}).duration || 0) };
}

const normText = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function pickBestCandidate(list, title, year) {
  const nt = normText(title);
  let best = null, bestScore = -1;
  for (const c of list) {
    const slugTitle = c.slug.replace(/-(movie|series)-\d+$/, '').replace(/-/g, ' ');
    const s = normText(slugTitle);
    const ct = normText(c.title).replace(/\s*\(\d{4}\)\s*$/, '').trim();
    let titleScore = 0;
    if (s === nt || ct === nt) titleScore = 100;
    else if (s.startsWith(nt + ' ') || ct.startsWith(nt + ' ') || nt.startsWith(s + ' ') || nt.startsWith(ct + ' ')) titleScore = 70;
    else {
      const words = nt.split(' ').filter((w) => w.length > 2);
      const candWords = new Set((s + ' ' + ct).split(' '));
      const hit = words.filter((w) => candWords.has(w)).length;
      titleScore = words.length ? (hit / words.length) * 60 : 0;
    }
    const yearM = /\((\d{4})\)/.exec(String(c.title)) || /-(\d{4})-/.exec(String(c.slug));
    const candYear = yearM ? Number(yearM[1]) : null;
    let score = titleScore;
    if (year && candYear) score += candYear === Number(year) ? 10 : -25;
    else if (year && (String(c.title).includes(String(year)) || c.slug.includes(String(year)))) score += 10;
    // a year match alone must never qualify a different movie (Reckoning vs Freefall: A Reckoning ...)
    if (titleScore < 40) score = -1;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return bestScore >= 40 ? best : null;
}

// Probe all candidate files: pick a TBOX that is already ready (in worker preference order),
// otherwise wait on the working one with the smallest ETA within a bounded budget.
async function pickTboxCandidate(candidates) {
  const list = candidates.filter((c) => c && c.hubcloud_url);
  const probeOne = async (cand) => {
    const hc = await R.resolveHubCloud(cand.hubcloud_url);
    const tboxPage = hc.servers && hc.servers.tboxPage;
    if (!tboxPage) return { cand, hc, tboxPage: null, state: 'none' };
    let t;
    try { t = await R.resolveTbox(tboxPage); } catch (e) { return { cand, hc, tboxPage, state: 'error', err: e.message }; }
    const ready = t.state === 'ready' && !!t.streamUrl;
    return { cand, hc, tboxPage, state: ready ? 'ready' : (t.state || 'unknown'), eta: Number(t.eta) || 0, t };
  };
  const probes = [];
  for (let i = 0; i < list.length; i += 4) {
    const wave = list.slice(i, i + 4);
    const res = await Promise.all(wave.map(async (cand) => {
      try { return await probeOne(cand); }
      catch (e) { console.log(`[resolve] file ${cand.id} failed: ${e.message}`); return null; }
    }));
    for (const p of res) if (p) probes.push(p);
  }
  const ready = probes.find((p) => p.state === 'ready');
  if (ready) return { hc: ready.hc, cand: ready.cand, tboxPage: ready.tboxPage };
  const working = probes
    .filter((p) => p.tboxPage && p.state !== 'none' && p.state !== 'error')
    .sort((a, b) => (a.eta || 1e9) - (b.eta || 1e9));
  const deadline = Date.now() + 220000;
  for (const w of working) {
    const remain = deadline - Date.now();
    if (remain < 15000) break;
    const waitMs = Math.min(remain, Math.max(45000, (w.eta || 60) * 1000 + 45000));
    console.log(`[resolve] waiting on TBOX working file ${w.cand.id} eta=${w.eta}s (max ${Math.round(waitMs / 1000)}s)`);
    try {
      const t = await R.waitForTbox(w.tboxPage, { timeoutMs: waitMs, intervalMs: 4000 });
      if (t.state === 'ready' && t.streamUrl) return { hc: w.hc, cand: w.cand, tboxPage: w.tboxPage };
    } catch (e) { console.log(`[resolve] wait failed file ${w.cand.id}: ${e.message}`); }
  }
  const hadTbox = probes.some((p) => p.tboxPage);
  const states = probes.filter((p) => p.tboxPage).map((p) => `${p.cand.id}:${p.state}${p.eta ? `(eta ${p.eta}s)` : ''}`).join(', ');
  throw new Error(hadTbox ? `TBOX server not ready for any file [${states}]` : 'no TBOX server on any file');
}

// Cinemeta-sourced movies arrive without a 4khdhub page; resolve the page + file list here
// (GitHub runner egress reaches 4khdhub, the Worker does not) and persist through the Worker.
async function resolveOn4k(job) {
  await progress({ state: 'converting', phase: 'resolving-movie' }, { force: true });
  let chosen = null;
  const queries = [...new Set([job.year ? `${job.title} ${job.year}` : job.title, job.title])];
  for (const q of queries) {
    let cands = [];
    try { cands = await R.search4k(q); } catch (e) { console.error('[4k search]', q, e.message); continue; }
    if (!cands.length) continue;
    chosen = pickBestCandidate(cands, job.title, job.year);
    if (chosen) break;
  }
  let pageUrl = chosen ? chosen.url : (job.page_url || null);
  if (!pageUrl && job.slug && /-(movie|series)-\d+$/.test(job.slug)) pageUrl = `${R.ORIGIN_4K}/${job.slug}/`;
  if (!pageUrl) throw new Error(`could not find 4khdhub page for "${job.title}"`);
  console.log(`[resolve] page ${pageUrl}`);
  const r = await R.files4k(pageUrl);
  if (!r.files.length) throw new Error(`no files on ${r.pageUrl}`);
  const resp = await fetch(`${HUB}/internal/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-key': INTERNAL_KEY },
    body: JSON.stringify({ movieId: MOVIE_ID, pageUrl: r.pageUrl, poster: r.meta.poster || null, title: job.title, year: job.year || null, files: r.files }),
  });
  if (!resp.ok) throw new Error(`resolve persist ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const rr = await resp.json();
  if (!rr.hubcloud_url) throw new Error('resolver returned no hubcloud url');
  return rr;
}

async function fetchJob() {
  const url = `${HUB}/internal/job/${MOVIE_ID}?fileId=${FILE_ID}&key=${encodeURIComponent(INTERNAL_KEY)}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`job fetch ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return await r.json();
}

async function main() {
  if (!HUB || !INTERNAL_KEY || !MOVIE_ID || !GH_TOKEN || !GH_REPO) throw new Error('missing env (HUB_URL/INTERNAL_KEY/MOVIE_ID/GH_TOKEN/GH_REPO)');
  for (const d of [P.chunks, P.wav, P.audio, P.bundles]) fs.mkdirSync(d, { recursive: true });

  let job = await fetchJob();
  console.log(`[job] movie=${job.movieId} "${job.title}" file=${job.fileId} (${job.header || ''})`);
  await progress({ state: 'converting', phase: 'resolving', resetChunks: true }, { force: true });
  if (!job.hubcloud_url) {
    const resolved = await resolveOn4k(job);
    job = { ...job, ...resolved, title: resolved.title || job.title };
    console.log(`[resolved] file=${job.fileId} (${job.header || ''}) -> ${job.hubcloud_url.slice(0, 90)}`);
  }

  // Probe all candidate files for TBOX readiness; pick a ready one, else wait on smallest ETA.
  const candidates = (Array.isArray(job.candidates) && job.candidates.length)
    ? job.candidates
    : [{ id: job.fileId, header: job.header, hubcloud_url: job.hubcloud_url }];
  const picked = await pickTboxCandidate(candidates);
  console.log(`[resolve] using file ${picked.cand.id} (${picked.cand.header || ''})`);
  await progress({ state: 'converting', phase: 'preparing' }, { force: true });
  const desc = await S.openTbox(picked.tboxPage, { timeoutMs: 20000 });
  if (!desc.ready) throw new Error(`tbox not ready (state=${desc.state})`);
  await progress({ state: 'converting', phase: 'probing' }, { force: true });

  const headBuf = await S.inflateHead(desc, 8 * 1024 * 1024);
  fs.writeFileSync(P.head, headBuf);
  let probe;
  try { probe = await probeHead(P.head); } catch (e) { console.error('[probe] failed:', e.message); probe = { audioOrdinal: 0, duration: 0 }; }
  fs.rmSync(P.head, { force: true });
  const duration = probe.duration || 0;
  console.log(`[probe] duration=${duration}s audioOrdinal=${probe.audioOrdinal}`);
  await progress({ state: 'converting', phase: 'converting', duration }, { force: true });

  const relV = await ensureRelease(`live-${MOVIE_ID}-v`, `live-${MOVIE_ID} bundled chunks`);

  const fps = FPS, cs = CS, gop = GOP;
  const bufsize = `${parseInt(MAXRATE, 10) * 2}${MAXRATE.replace(/[0-9]/g, '')}`;
  const args = [
    '-hide_banner', '-y', '-analyzeduration', '300M', '-probesize', '300M', '-err_detect', 'ignore_err',
    '-fflags', '+genpts+discardcorrupt', '-i', 'pipe:0',
    '-map', '0:v:0', '-vf', `scale=${W}:${H}:flags=lanczos,format=yuv420p,fps=${fps}`,
    '-an', '-c:v', 'mpeg1video', '-b:v', VBIT, '-maxrate', MAXRATE, '-bufsize', bufsize,
    '-bf', '0', '-g', String(gop), '-sc_threshold', '1000000000',
    '-f', 'segment', '-segment_time', String(cs), '-segment_time_delta', '0.05', '-reset_timestamps', '1',
    path.join(P.chunks, 'chunk_%05d.m1v'),
    '-map', `0:a:${probe.audioOrdinal ?? 0}`, '-vn', '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
    '-f', 'segment', '-segment_time', String(cs), '-reset_timestamps', '1',
    path.join(P.wav, 'audio_%05d.wav'),
  ];
  const ff = spawn(FFMPEG, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  let ffErr = '';
  ff.stderr.on('data', (d) => { ffErr += d; if (ffErr.length > 8000) ffErr = ffErr.slice(-4000); });
  ff.stdin.on('error', () => {});
  const ffDone = new Promise((resolve) => {
    ff.on('close', (code) => resolve(code));
    ff.on('error', (e) => { ffErr += e.message; resolve(-1); });
  });
  const src = S.mkvStream(desc, {});
  src.on('error', (e) => { console.error('[src] error', e.message); try { ff.stdin.destroy(); } catch {} });
  src.pipe(ff.stdin);

  let nextVideo = 0, videoUploaded = 0;
  let nextAudio = 0, audioContig = 0;
  const audioDone = new Set();
  const audioEncoded = new Set();
  const chunkMap = [];
  let nextBundle = 0;
  let bundleStart = 0;
  let ffClosed = false;
  let stop = false;
  const errors = [];

  const trackAudio = (idx) => {
    audioDone.add(idx);
    while (audioDone.has(audioContig)) { audioDone.delete(audioContig); audioContig++; }
  };

  // video watcher: a segmented .m1v is complete once the next segment exists (or ffmpeg exits)
  let videoBusy = false;
  const pumpVideo = async () => {
    if (videoBusy || stop) return;
    videoBusy = true;
    try {
      while (!stop) {
        const cur = path.join(P.chunks, `chunk_${pad5(nextVideo)}.m1v`);
        const nxt = path.join(P.chunks, `chunk_${pad5(nextVideo + 1)}.m1v`);
        if (!fs.existsSync(cur) || !fs.statSync(cur).size) break;
        if (!fs.existsSync(nxt) && !ffClosed) break;
        nextVideo++;
      }
    } catch (e) {
      errors.push(`video: ${e.message}`);
      stop = true;
    }
    videoBusy = false;
  };

  // audio workers: persistent python processes encode each .v4a; files stay on disk for bundling
  const workers = [];
  let audioClosed = false;
  const retryAudio = [];
  const attachWorker = (wk) => {
    const proc = spawn(PYTHON, ['-u', path.join(__dirname, 'v4a_encode.py'), '--worker'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    wk.proc = proc;
    wk.buf = '';
    wk.busy = null;
    wk.dead = false;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => {
      wk.buf += d;
      let nl;
      while ((nl = wk.buf.indexOf('\n')) !== -1) {
        const line = wk.buf.slice(0, nl).trim();
        wk.buf = wk.buf.slice(nl + 1);
        if (!line) continue;
        let res = {};
        try { res = JSON.parse(line); } catch {}
        const idx = wk.busy;
        wk.busy = null;
        if (idx === null || idx === undefined) continue;
        if (res.ok) {
          audioEncoded.add(idx);
          trackAudio(idx);
        } else {
          console.error(`[audio] encode ${idx} failed: ${res.error}`);
          retryAudio.push(idx);
        }
      }
    });
    proc.stderr.on('data', (d) => { console.error('[python]', String(d).slice(-300)); });
    proc.stdin.on('error', () => {});
    proc.on('exit', () => {
      wk.dead = true;
      if (wk.busy !== null) { retryAudio.push(wk.busy); wk.busy = null; }
      if (!stop && !audioClosed) { try { attachWorker(wk); } catch (e) { errors.push(`audio-worker: ${e.message}`); } }
    });
    return wk;
  };
  for (let i = 0; i < AUDIO_CONC; i++) workers.push(attachWorker({ busy: null }));

  const pumpAudio = () => {
    if (stop) return;
    try {
      while (retryAudio.length) {
        const idle = workers.find((wk) => wk.busy === null && !wk.dead);
        if (!idle) break;
        const idx = retryAudio.shift();
        const w = path.join(P.wav, `audio_${pad5(idx)}.wav`);
        const o = path.join(P.audio, `audio_${pad5(idx)}.v4a`);
        if (!fs.existsSync(w)) continue;
        idle.busy = idx;
        fs.rmSync(o, { force: true });
        idle.proc.stdin.write(`${w}\t${o}\n`);
      }
      for (;;) {
        const w = path.join(P.wav, `audio_${pad5(nextAudio)}.wav`);
        if (!fs.existsSync(w)) break;
        const nxt = path.join(P.wav, `audio_${pad5(nextAudio + 1)}.wav`);
        if (!fs.existsSync(nxt) && !ffClosed) break;
        if (!fs.statSync(w).size) break;
        const idle = workers.find((wk) => wk.busy === null && !wk.dead);
        if (!idle) break;
        const idx = nextAudio++;
        const o = path.join(P.audio, `audio_${pad5(idx)}.v4a`);
        fs.rmSync(o, { force: true });
        idle.busy = idx;
        idle.proc.stdin.write(`${w}\t${o}\n`);
      }
    } catch (e) { errors.push(`audio-pump: ${e.message}`); }
  };

  // bundle pump: combine BUNDLE_SIZE finished video+audio chunks into one release asset upload
  // (binary V4B1: 4s "V4B1", u32 count, count*(u32 vLen, u32 aLen), then per chunk video+audio).
  let bundleBusy = false;
  const pumpBundle = async () => {
    if (bundleBusy || stop) return;
    bundleBusy = true;
    try {
      while (!stop) {
        const avail = nextVideo - bundleStart;
        if (avail <= 0) break;
        let count;
        if (avail >= BUNDLE_SIZE) count = BUNDLE_SIZE;
        else if (ffClosed) count = avail;
        else break;
        let allAudio = true;
        for (let i = bundleStart; i < bundleStart + count; i++) {
          if (!audioEncoded.has(i)) { allAudio = false; break; }
        }
        if (!allAudio) break;

        const members = [];
        let offset = 8 + count * 8;
        let ok = true;
        for (let i = bundleStart; i < bundleStart + count; i++) {
          const vp = path.join(P.chunks, `chunk_${pad5(i)}.m1v`);
          const ap = path.join(P.audio, `audio_${pad5(i)}.v4a`);
          if (!fs.existsSync(vp) || !fs.existsSync(ap)) { ok = false; break; }
          const vb = fs.readFileSync(vp);
          const ab = fs.readFileSync(ap);
          if (!vb.length || !ab.length) { ok = false; break; }
          const vOff = offset; offset += vb.length;
          const aOff = offset; offset += ab.length;
          members.push({ i, vb, ab, vOff, aOff });
        }
        if (!ok) break;

        const header = Buffer.alloc(8 + count * 8);
        header.write('V4B1', 0, 'ascii');
        header.writeUInt32LE(count, 4);
        let hp = 8;
        for (const m of members) {
          header.writeUInt32LE(m.vb.length, hp);
          header.writeUInt32LE(m.ab.length, hp + 4);
          hp += 8;
        }
        const parts = [header];
        for (const m of members) { parts.push(m.vb); parts.push(m.ab); }
        const bundleIdx = nextBundle;
        const bundlePath = path.join(P.bundles, `bundle_${pad5(bundleIdx)}.bin`);
        fs.writeFileSync(bundlePath, Buffer.concat(parts));

        const t0 = Date.now();
        await uploadAsset(relV.upload_url, bundlePath, `bundle_${pad5(bundleIdx)}.bin`);
        fs.rmSync(bundlePath, { force: true });
        for (const m of members) {
          chunkMap[m.i] = [bundleIdx, m.vOff, m.vb.length, m.aOff, m.ab.length];
          fs.rmSync(path.join(P.chunks, `chunk_${pad5(m.i)}.m1v`), { force: true });
          fs.rmSync(path.join(P.wav, `audio_${pad5(m.i)}.wav`), { force: true });
          fs.rmSync(path.join(P.audio, `audio_${pad5(m.i)}.v4a`), { force: true });
        }
        nextBundle++;
        bundleStart += count;
        videoUploaded = bundleStart;
        audioContig = bundleStart;
        console.log(`[bundle] uploaded ${bundleIdx} chunks ${bundleStart - count}..${bundleStart - 1} (${(offset / 1048576).toFixed(2)} MB in ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
        await progress({ state: 'converting', phase: 'converting', chunksReady: videoUploaded, audioReady: audioContig, chunkMap }, { force: true });
      }
    } catch (e) {
      errors.push(`bundle-upload: ${e.message}`);
      stop = true;
    }
    bundleBusy = false;
  };

  const timers = [
    setInterval(() => { pumpVideo(); }, 300),
    setInterval(() => { pumpAudio(); }, 300),
    setInterval(() => { pumpBundle(); }, 300),
    setInterval(() => { progress({ state: 'converting', phase: 'converting', chunksReady: videoUploaded, audioReady: audioContig }); }, 4000),
  ];

  const code = await ffDone;
  ffClosed = true;
  for (const t of timers) clearInterval(t);
  await sleep(300);

  // drain video watcher until all segment files are accounted for
  for (;;) {
    await pumpVideo();
    while (videoBusy && !stop) await sleep(30);
    const cur = path.join(P.chunks, `chunk_${pad5(nextVideo)}.m1v`);
    if (!fs.existsSync(cur) || !fs.statSync(cur).size) break;
    await sleep(50);
  }

  // drain audio encodes until every chunk is encoded to .v4a
  let stall = 0;
  while (!stop) {
    pumpAudio();
    const allEncoded = audioEncoded.size >= nextVideo;
    const workersIdle = workers.every((wk) => wk.busy === null || wk.dead);
    const wavNext = path.join(P.wav, `audio_${pad5(nextAudio)}.wav`);
    const hasMoreWav = fs.existsSync(wavNext) && fs.statSync(wavNext).size > 0;
    if (workersIdle && retryAudio.length === 0 && allEncoded && !hasMoreWav) {
      if (++stall > 40) break;
    } else stall = 0;
    await sleep(100);
  }
  audioClosed = true;
  for (const wk of workers) { try { wk.proc.stdin.write('quit\n'); } catch {} try { wk.proc.kill(); } catch {} }

  if (errors.length) throw new Error(errors.slice(0, 5).join(' | '));
  if (code !== 0) throw new Error(`ffmpeg exit ${code}: ${ffErr.slice(-400)}`);

  // drain remaining bundles (including the final short bundle)
  let bstall = 0, lastStart = -1;
  while (!stop && bundleStart < nextVideo) {
    await pumpBundle();
    while (bundleBusy && !stop) await sleep(50);
    if (bundleStart === lastStart) {
      if (++bstall > 1200) throw new Error(`bundle upload stalled at ${bundleStart}/${nextVideo}`);
    } else { bstall = 0; lastStart = bundleStart; }
    await sleep(100);
  }
  if (errors.length) throw new Error(errors.slice(0, 5).join(' | '));
  if (!audioEncoded.size || audioEncoded.size < nextVideo) throw new Error(`audio incomplete: encoded=${audioEncoded.size}/${nextVideo}`);
  if (videoUploaded !== nextVideo) throw new Error(`video incomplete: bundled=${videoUploaded}/${nextVideo}`);

  const totalChunks = Math.max(1, videoUploaded);
  const totalFrames = Math.min(Math.max(1, Math.round(duration * fps)), totalChunks * fps * cs);
  console.log(`[done] bundles=${nextBundle} chunks=${videoUploaded} audio=${nextVideo} duration=${duration} totalFrames=${totalFrames} totalChunks=${totalChunks}`);
  await progress({
    state: 'ready', phase: 'ready', complete: true,
    duration, chunksReady: videoUploaded, audioReady: videoUploaded, totalChunks, totalFrames, chunkMap,
  }, { force: true, retries: 8 });
  fs.rmSync(OUT, { recursive: true, force: true });
}

main().catch(async (e) => {
  console.error('[fatal]', e && e.stack || e);
  try { await progress({ state: 'error', phase: 'error', error: String(e && e.message || e).slice(0, 500) }, { force: true, retries: 5 }); } catch {}
  process.exitCode = 1;
});
