// language: JavaScript, runtime: Node 24 (global fetch, FormData), file: deploy_worker.js
// Deploys worker.js + D1 binding + secrets + cron schedule + workers.dev subdomain through the
// Cloudflare REST API (avoids wrangler's interactive prompts on Windows).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');

const TOKEN_FILE = process.env.CF_TOKEN_FILE || 'C:\\Users\\phnxnd\\Downloads\\robloxmediaplayer\\.cloudflare_token';
const ACCOUNT = process.env.CF_ACCOUNT_ID || '907637abc82f22a7bd5d1efd627b5cc1';
const D1_ID = process.env.CF_D1_ID || '42591614-4047-452a-bf0e-90ec2e8dad3b';
const SCRIPT = 'roblox-live-catalog';
const TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
const API = 'https://api.cloudflare.com/client/v4';

async function cf(method, p, body, isForm = false) {
  const headers = { authorization: `Bearer ${TOKEN}` };
  let payload;
  if (isForm) payload = body;
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const r = await fetch(`${API}${p}`, { method, headers, body: payload });
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch { j = { raw: text }; }
  if (!r.ok || j.success === false) {
    throw new Error(`CF ${method} ${p} -> ${r.status} ${JSON.stringify(j.errors || j).slice(0, 500)}`);
  }
  return j.result;
}

async function main() {
  const internalKeyFile = path.join(__dirname, 'internal_key.txt');
  let internalKey = fs.existsSync(internalKeyFile) ? fs.readFileSync(internalKeyFile, 'utf8').trim() : '';
  if (!internalKey) {
    internalKey = require('node:crypto').randomBytes(24).toString('hex');
    fs.writeFileSync(internalKeyFile, internalKey);
  }
  const githubToken = process.env.GH_WORKER_TOKEN || execSync('gh auth token --user ItsPhnx', { encoding: 'utf8' }).trim();

  const workerSource = fs.readFileSync(path.join(__dirname, 'worker.js'), 'utf8');
  const metadata = {
    main_module: 'worker.js',
    compatibility_date: '2026-12-30',
    bindings: [
      { type: 'd1', name: 'DB', id: D1_ID },
      { type: 'plain_text', name: 'GITHUB_REPO', text: 'ItsPhnx/roblox-live-catalog' },
      { type: 'plain_text', name: 'GITHUB_REF', text: 'main' },
      { type: 'plain_text', name: 'IDLE_TTL_SEC', text: '1800' },
      { type: 'plain_text', name: 'MAX_CONCURRENT_CONVERSIONS', text: '3' },
      { type: 'plain_text', name: 'MAX_CACHED_MOVIES', text: '3' },
      { type: 'plain_text', name: 'MAX_QUEUE', text: '24' },
    ],
  };
  const form = new FormData();
  form.append('metadata', JSON.stringify(metadata));
  form.append('worker.js', new Blob([workerSource], { type: 'application/javascript+module' }), 'worker.js');
  const dep = await cf('PUT', `/accounts/${ACCOUNT}/workers/scripts/${SCRIPT}`, form, true);
  console.log('[deploy] script uploaded', dep && dep.id ? dep.id : '');

  try {
    await cf('POST', `/accounts/${ACCOUNT}/d1/database/${D1_ID}/query`, { sql: 'ALTER TABLE cache_state ADD COLUMN chunk_map TEXT' });
    console.log('[deploy] migration: added cache_state.chunk_map');
  } catch (e) {
    console.log('[deploy] migration: cache_state.chunk_map present');
  }
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS convert_queue (
       movie_id INTEGER PRIMARY KEY,
       file_id INTEGER,
       requested_at INTEGER NOT NULL,
       state TEXT NOT NULL DEFAULT 'queued',
       claimed_at INTEGER
     )`,
    'CREATE INDEX IF NOT EXISTS idx_convert_queue_state ON convert_queue(state, requested_at)',
  ]) {
    try {
      await cf('POST', `/accounts/${ACCOUNT}/d1/database/${D1_ID}/query`, { sql });
      console.log('[deploy] migration:', sql.split('\n')[0].slice(0, 70));
    } catch (e) {
      console.log('[deploy] migration failed:', e.message.slice(0, 120));
    }
  }

  for (const [name, text] of [['INTERNAL_KEY', internalKey], ['GITHUB_TOKEN', githubToken]]) {
    await cf('PUT', `/accounts/${ACCOUNT}/workers/scripts/${SCRIPT}/secrets`, { name, text, type: 'secret_text' });
    console.log(`[deploy] secret ${name} set`);
  }

  // workers.dev subdomain must exist before schedules/routes can be configured
  let sub = null;
  try {
    const s = await cf('GET', `/accounts/${ACCOUNT}/workers/subdomain`);
    sub = s && s.subdomain;
  } catch (e) { /* none yet */ }
  if (!sub) {
    for (const wanted of ['itsphnx', `itsphnx-${Math.floor(Math.random() * 9000 + 1000)}`]) {
      for (const method of ['PUT', 'POST']) {
        try {
          const s = await cf(method, `/accounts/${ACCOUNT}/workers/subdomain`, { subdomain: wanted });
          sub = s && s.subdomain;
          break;
        } catch (e) { console.log(`[deploy] subdomain ${method} ${wanted} failed:`, e.message.slice(0, 160)); }
      }
      if (sub) break;
    }
  }
  if (!sub) throw new Error('could not obtain workers.dev subdomain');
  console.log('[deploy] workers.dev subdomain:', sub);
  await cf('POST', `/accounts/${ACCOUNT}/workers/scripts/${SCRIPT}/subdomain`, { enabled: true, previews_enabled: false });
  console.log('[deploy] workers.dev route enabled');
  await cf('PUT', `/accounts/${ACCOUNT}/workers/scripts/${SCRIPT}/schedules`, [{ cron: '* * * * *' }]);
  console.log('[deploy] cron schedule set');
  const host = `${SCRIPT}.${sub}.workers.dev`;
  console.log(`[deploy] live at https://${host}`);
  fs.writeFileSync(path.join(__dirname, 'worker_url.txt'), `https://${host}\n`);
  fs.writeFileSync(path.join(__dirname, '.env.json'), JSON.stringify({ url: `https://${host}`, accountId: ACCOUNT, d1Id: D1_ID, internalKey }, null, 2));
}

main().catch((e) => { console.error('[deploy] FAILED:', e.message); process.exitCode = 1; });
