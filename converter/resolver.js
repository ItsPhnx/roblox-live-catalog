// language: JavaScript, runtime: Node 24 (global fetch, no browser, no deps), target: 4khdhub.lol -> HubCloud/TBOX direct stream
// Pure HTTP resolver for the live catalog pipeline. No Chromium, no CAPTCHA, no shortener bypass.
//
// Chain:
//   https://4khdhub.lol/?s=<query>                         search -> movie page slugs
//   https://4khdhub.lol/<slug>/                            movie page -> download-item cards (title, size, HubCloud link)
//   https://greenmotors.club/?id=<b64>                     302 -> greenmotors.cc/?id=<b64>  (sets localStorage 'o')
//   mediator page                                           o = b64(b64(rot13(b64(json)))) -> json.o (b64) = hubcloud.mov drive URL
//   https://hubcloud.mov/<drive path>                       page -> "Generate Direct Download Link" = gamerxyt.com resolver
//   https://gamerxyt.com/hubcloud.php?...                   page -> Download [FSLv2] / [FSL] / [TBOX Server] hrefs
//   TBOX: https://hubcloud.mov/drive/zd/<token>             -> GET /drive/zd/api.php?t=<token> -> json.link
//   json.link = https://ddl2.cloudserver-*.workers.dev/.../<name>.mkv.zip   Range-capable (206), deflate zip of the mkv
//
// CLI:
//   node resolver.js search "<query>"
//   node resolver.js files  "<movie page url or slug>"
//   node resolver.js resolve "<greenmotors hubcloud link>"     (full chain, prints every server + range test)

'use strict';

const ORIGIN_4K = 'https://4khdhub.lol';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const b64 = (s) => Buffer.from(s, 'base64').toString('utf8');
const rot13 = (s) => s.replace(/[a-zA-Z]/g, (c) => {
  const code = c.charCodeAt(0) + 13;
  const limit = c <= 'Z' ? 90 : 122;
  return String.fromCharCode(code <= limit ? code : code - 26);
});
const decodeEntities = (s) => s.replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&#039;/g, "'").replace(/&#8217;/g, "'");
const stripTags = (s) => decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

async function httpGet(url, headers = {}) {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: {
      'user-agent': UA,
      'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      ...headers,
    },
  });
  const text = await res.text();
  return { status: res.status, url: res.url, text, headers: res.headers };
}

// ---------- 4khdhub ----------

async function search4k(query) {
  const r = await httpGet(`${ORIGIN_4K}/?s=${encodeURIComponent(query)}`);
  if (r.status !== 200) throw new Error(`search status ${r.status}`);
  const out = [];
  const seen = new Set();
  const re = /<a[^>]+href="(\/[^"?#]+-movie-\d+\/)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(r.text))) {
    const href = m[1];
    if (seen.has(href)) continue;
    seen.add(href);
    const title = stripTags(m[2]);
    if (title.length < 2) continue;
    out.push({ title, slug: href.replace(/^\/|\/$/g, ''), url: ORIGIN_4K + href });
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
      label: stripTags(x[2]),
      url: x[1],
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

function parseMovieMeta(html, url) {
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html);
  const titleTag = /<title>([^<]*)<\/title>/.exec(html);
  const og = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html)
    || /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i.exec(html);
  let title = h1 ? stripTags(h1[1]) : (titleTag ? titleTag[1].trim() : '');
  title = title.replace(/\s*[-–]\s*4KHDHub.*$/i, '').trim();
  const slugM = /\/([^/]+)\/\s*$/.exec(url);
  return { title, poster: og ? decodeEntities(og[1]) : null, slug: slugM ? slugM[1] : '' };
}

function parseListingSlugs(html) {
  const out = new Set();
  for (const m of html.matchAll(/href="((?:https:\/\/4khdhub\.lol)?\/[a-z0-9][a-z0-9\-]+-(?:movie|series)-\d+\/)"/g)) {
    const href = m[1].startsWith('http') ? m[1] : ORIGIN_4K + m[1];
    out.add(href.replace(/\/$/, ''));
  }
  return [...out];
}

async function files4k(pageUrlOrSlug) {
  const url = /^https?:/.test(pageUrlOrSlug)
    ? pageUrlOrSlug
    : `${ORIGIN_4K}/${pageUrlOrSlug.replace(/^\/|\/$/g, '')}/`;
  const r = await httpGet(url);
  if (r.status !== 200) throw new Error(`page status ${r.status}`);
  return { pageUrl: r.url, meta: parseMovieMeta(r.text, r.url), files: parseMoviePage(r.text) };
}

// ---------- mediator ----------

async function resolveMediator(greenLink) {
  const r = await httpGet(greenLink);
  const m = /s\('o','([^']+)'/.exec(r.text);
  if (!m) throw new Error(`mediator: no o token at ${r.url} (status ${r.status})`);
  const json = JSON.parse(b64(rot13(b64(b64(m[1])))));
  const dest = b64(json.o).replace(/\\\//g, '/');
  return { dest, wait: json.w, landing: r.url };
}

// ---------- hubcloud -> servers ----------

async function resolveHubCloud(greenLink) {
  const med = await resolveMediator(greenLink);
  const hc = await httpGet(med.dest);
  if (hc.status !== 200) throw new Error(`hubcloud page status ${hc.status}`);
  const titleM = /<title>([^<]*)<\/title>/.exec(hc.text);
  const title = titleM ? titleM[1].trim() : '';
  let gen = /href="([^"]*hubcloud\.php[^"]*)"/.exec(hc.text);
  if (!gen) throw new Error('hubcloud page: no resolver link');
  gen = decodeEntities(gen[1]);
  const gr = await httpGet(gen, { referer: med.dest });
  if (gr.status !== 200) throw new Error(`resolver status ${gr.status}`);
  const servers = [...gr.text.matchAll(/<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
    .map((x) => ({ url: decodeEntities(x[1]), label: stripTags(x[2]) }))
    .filter((x) => /Download \[|Server\]/i.test(x.label));
  const pick = (re) => (servers.find((s) => re.test(s.label)) || {}).url || null;
  return {
    title,
    hubcloudUrl: med.dest,
    resolverUrl: gen,
    servers: {
      fslv2: pick(/FSLv2/i),
      fsl: pick(/FSL Server/i),
      tboxPage: pick(/TBOX/i),
    },
  };
}

// ---------- TBOX ----------

async function resolveTbox(tboxPageUrl) {
  const token = /\/drive\/zd\/([^/?#]+)/.exec(tboxPageUrl);
  if (!token) throw new Error('tbox: bad page url');
  const api = `https://hubcloud.mov/drive/zd/api.php?t=${encodeURIComponent(token[1])}`;
  const r = await httpGet(api, { referer: tboxPageUrl, accept: 'application/json,*/*' });
  if (r.status !== 200) throw new Error(`tbox api status ${r.status}`);
  const j = JSON.parse(r.text);
  return {
    state: j.state,
    name: j.name,
    mkvSize: j.size,
    eta: j.eta,
    streamUrl: j.link ? j.link.replace(/\\\//g, '/') : null, // Range-capable zip of the mkv (deflate)
  };
}

// TBOX can answer state:"working" with an eta before the worker link exists; poll api.php until ready.
async function waitForTbox(tboxPageUrl, { timeoutMs = 180000, intervalMs = 4000 } = {}) {
  const started = Date.now();
  let last = null;
  for (;;) {
    last = await resolveTbox(tboxPageUrl);
    if (last.state === 'ready' && last.streamUrl) return last;
    if (Date.now() - started >= timeoutMs) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function rangeProbe(url) {
  const r = await fetch(url, { headers: { 'user-agent': UA, range: 'bytes=0-1023' }, redirect: 'follow' });
  const buf = Buffer.from(await r.arrayBuffer());
  return {
    status: r.status,
    contentRange: r.headers.get('content-range'),
    contentType: r.headers.get('content-type'),
    acceptRanges: r.headers.get('accept-ranges'),
    first4Hex: buf.subarray(0, 4).toString('hex'), // 504b0304 = zip local header, 1a45dfa3 = raw mkv
  };
}

async function fullResolve(greenLink) {
  const hc = await resolveHubCloud(greenLink);
  const result = { title: hc.title, hubcloudUrl: hc.hubcloudUrl, servers: { ...hc.servers }, checks: {} };
  if (hc.servers.fslv2) result.checks.fslv2 = await rangeProbe(hc.servers.fslv2);
  if (hc.servers.fsl) result.checks.fsl = await rangeProbe(hc.servers.fsl);
  if (hc.servers.tboxPage) {
    try {
      const tbx = await resolveTbox(hc.servers.tboxPage);
      result.tbox = tbx;
      if (tbx.streamUrl) result.checks.tbox = await rangeProbe(tbx.streamUrl);
    } catch (e) {
      result.tboxError = e.message;
    }
  }
  return result;
}

// ---------- CLI ----------

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'search') {
    console.log(JSON.stringify(await search4k(arg || ''), null, 2));
  } else if (cmd === 'files') {
    const r = await files4k(arg || '');
    console.log(`page: ${r.pageUrl}\nfiles: ${r.files.length}`);
    for (const f of r.files) console.log(`  [${f.size}] ${f.header}\n      file: ${f.file}`);
    console.log(JSON.stringify(r.files[0] || null, null, 2));
  } else if (cmd === 'resolve') {
    console.log(JSON.stringify(await fullResolve(arg || ''), null, 2));
  } else {
    console.log('usage: node resolver.js search "<q>" | files "<url|slug>" | resolve "<hubcloud greenmotors link>"');
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('ERR:', e.message); process.exitCode = 1; });
}

module.exports = {
  search4k, files4k, parseMoviePage, parseMovieMeta, parseListingSlugs,
  resolveMediator, resolveHubCloud, resolveTbox, waitForTbox, rangeProbe, fullResolve,
  httpGet, ORIGIN_4K,
};
