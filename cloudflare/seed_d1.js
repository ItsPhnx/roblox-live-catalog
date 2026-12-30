// language: JavaScript, runtime: Node 24 (node:sqlite + fetch), file: seed_d1.js
// Applies schema.sql and copies movies + files from the local catalog.db into the D1 database.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const TOKEN = fs.readFileSync('C:\\Users\\phnxnd\\Downloads\\robloxmediaplayer\\.cloudflare_token', 'utf8').trim();
const ACCOUNT = '907637abc82f22a7bd5d1efd627b5cc1';
const D1_ID = '42591614-4047-452a-bf0e-90ec2e8dad3b';

async function d1(sql, params = []) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${D1_ID}/query`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sql, params }),
  });
  const j = await r.json();
  if (!r.ok || j.success === false) throw new Error(`D1 ${r.status}: ${JSON.stringify(j.errors || j).slice(0, 400)} sql=${sql.slice(0, 80)}`);
  return j.result;
}

async function main() {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  // D1 HTTP query accepts one statement per call; split on ";" at line ends (no semicolons inside objects)
  const stmts = schema.split(';').map((s) => s.replace(/--.*$/gm, '').trim()).filter(Boolean);
  for (const s of stmts) {
    await d1(s + ';');
  }
  console.log('[schema] applied', stmts.length, 'statements');

  const db = new DatabaseSync(path.join(__dirname, '..', 'catalog.db'), { readOnly: true });
  const movies = db.prepare('SELECT id, slug, title, year, kind, poster, page_url, updated_at FROM movies').all();
  const files = db.prepare('SELECT id, movie_id, header, filename, size_text, size_bytes, quality, hubcloud_url, hubdrive_url, created_at FROM files').all();
  db.close();

  let mCount = 0;
  for (const m of movies) {
    await d1(
      'INSERT INTO movies (id, slug, title, year, kind, poster, page_url, updated_at) VALUES (?,?,?,?,?,?,?,?) ' +
      'ON CONFLICT(slug) DO UPDATE SET title=excluded.title, year=excluded.year, kind=excluded.kind, poster=excluded.poster, page_url=excluded.page_url, updated_at=excluded.updated_at',
      [m.id, m.slug, m.title, m.year ?? null, m.kind || 'movie', m.poster ?? null, m.page_url, m.updated_at || Date.now()]
    );
    mCount++;
  }
  let fCount = 0;
  for (const f of files) {
    try {
      await d1(
        'INSERT INTO files (id, movie_id, header, filename, size_text, size_bytes, quality, hubcloud_url, hubdrive_url, created_at) VALUES (?,?,?,?,?,?,?,?,?,?) ' +
        'ON CONFLICT(hubcloud_url) DO UPDATE SET movie_id=excluded.movie_id, header=excluded.header, filename=excluded.filename, size_text=excluded.size_text, size_bytes=excluded.size_bytes, quality=excluded.quality',
        [f.id, f.movie_id, f.header || '', f.filename ?? null, f.size_text ?? null, f.size_bytes ?? null, f.quality ?? null, f.hubcloud_url, f.hubdrive_url ?? null, f.created_at || Date.now()]
      );
      fCount++;
    } catch (e) {
      console.log('[files] skip', f.id, e.message.slice(0, 120));
    }
  }
  console.log(`[seed] movies=${mCount}/${movies.length} files=${fCount}/${files.length}`);
  const check = await d1('SELECT (SELECT COUNT(*) FROM movies) AS movies, (SELECT COUNT(*) FROM files) AS files');
  console.log('[verify]', JSON.stringify(check[0].results));
}

main().catch((e) => { console.error('[seed] FAILED:', e.message); process.exitCode = 1; });
