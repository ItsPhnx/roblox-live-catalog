// language: JavaScript, runtime: Node 24 (fetch + zlib), file: live_catalog/stream.js
// TBOX worker link -> Range-fetch the deflate ZIP payload -> inflateRaw -> Readable byte stream of the MKV.
// The worker link is a zip (method 8, data descriptor, zip64) whose single member is the raw mkvtoolnix MKV.
'use strict';

const zlib = require('node:zlib');
const R = require('./resolver.js');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function rangeFetch(url, start, end) {
  const res = await fetch(url, { headers: { 'user-agent': UA, range: `bytes=${start}-${end}` }, redirect: 'follow' });
  if (res.status !== 206 && res.status !== 200) {
    throw new Error(`range ${start}-${end} -> HTTP ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { buf, contentRange: res.headers.get('content-range') };
}

function parseTotal(contentRange) {
  const m = /\/(\d+)$/.exec(contentRange || '');
  return m ? Number(m[1]) : 0;
}

// Resolve a TBOX page URL (https://hubcloud.mov/drive/zd/<token>) to a ready stream descriptor.
async function openTbox(tboxPageUrl, { timeoutMs = 180000, intervalMs = 4000 } = {}) {
  const t = await R.waitForTbox(tboxPageUrl, { timeoutMs, intervalMs });
  if (t.state !== 'ready' || !t.streamUrl) {
    return { ready: false, state: t.state, eta: t.eta, mkvSize: t.mkvSize, name: t.name };
  }
  const url = t.streamUrl;
  const head = await rangeFetch(url, 0, 511);
  const buf = head.buf;
  if (buf.length < 30 || buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error('tbox: not a zip payload');
  const method = buf.readUInt16LE(8);
  if (method !== 8) throw new Error(`tbox: unexpected zip method ${method}`);
  const nameLen = buf.readUInt16LE(26);
  const extraLen = buf.readUInt16LE(28);
  const dataOffset = 30 + nameLen + extraLen;
  const totalZip = parseTotal(head.contentRange);
  const memberName = buf.subarray(30, 30 + nameLen).toString('utf8');
  return { ready: true, url, dataOffset, totalZip, mkvSize: t.mkvSize, name: t.name || memberName, memberName, state: t.state };
}

// Readable of inflated MKV bytes starting at the first byte of the member (works sequentially from t=0).
function mkvStream(desc, { chunkBytes = 2 * 1024 * 1024, onBytes } = {}) {
  const inflater = zlib.createInflateRaw();
  let finished = false;
  let pulled = 0;
  inflater.on('end', () => { finished = true; });
  inflater.on('close', () => { finished = true; });
  inflater.on('error', () => { finished = true; });

  (async () => {
    let pos = desc.dataOffset;
    const end = desc.totalZip - 1;
    try {
      while (!finished && pos <= end) {
        const stop = Math.min(end, pos + chunkBytes - 1);
        let r;
        for (let attempt = 0; attempt < 4; attempt++) {
          try { r = await rangeFetch(desc.url, pos, stop); break; }
          catch (e) { if (attempt === 3) throw e; await new Promise((z) => setTimeout(z, 1200 * (attempt + 1))); }
        }
        pos = stop + 1;
        pulled += r.buf.length;
        if (onBytes) onBytes(pulled);
        if (finished || inflater.destroyed) break;
        if (!inflater.write(r.buf)) {
          await new Promise((resolve) => {
            const done = () => { cleanup(); resolve(); };
            const cleanup = () => {
              inflater.off('drain', done); inflater.off('close', done);
              inflater.off('end', done); inflater.off('error', done);
            };
            inflater.once('drain', done); inflater.once('close', done);
            inflater.once('end', done); inflater.once('error', done);
          });
        }
      }
      if (!finished) inflater.end();
    } catch (e) {
      inflater.destroy(e);
    }
  })();
  return inflater;
}

// Inflate the first maxBytes of the MKV into a Buffer (used for a quick ffprobe of the head).
async function inflateHead(desc, maxBytes = 8 * 1024 * 1024) {
  const s = mkvStream(desc);
  const parts = [];
  let total = 0;
  for await (const chunk of s) {
    parts.push(chunk);
    total += chunk.length;
    if (total >= maxBytes) { s.destroy(); break; }
  }
  return Buffer.concat(parts).subarray(0, total);
}

module.exports = { openTbox, mkvStream, inflateHead, rangeFetch };
