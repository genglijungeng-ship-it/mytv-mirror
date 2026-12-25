// altare-verifier: 24h live-source probe (backup / second pair of eyes).
// Overseas probe failures are only "suspect" — never judged dead here.
// No proxying/forwarding of any kind. Zero dependencies.
import http from 'node:http';
import fs from 'node:fs';

const PORT = process.env.PORT || 3000;
const PLAYLIST_URL = process.env.PLAYLIST_URL || '';
const PLAYLIST_FILE = process.env.PLAYLIST_FILE || ''; // local testing only
const BATCH = +(process.env.BATCH || 100);            // entries per round
const INTERVAL_MS = +(process.env.INTERVAL_MS || 120000); // round interval
const CONCURRENCY = +(process.env.CONCURRENCY || 8);
const TIMEOUT_MS = +(process.env.TIMEOUT_MS || 6000);
const REFRESH_MS = +(process.env.REFRESH_MS || 6 * 3600e3);
const SKIP_PATTERNS = (process.env.SKIP_HOST_PATTERNS || '')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const STATE_FILE = process.env.STATE_FILE || './state.json';

let entries = [];       // {name, group, url, ua}
let cursor = 0;
let results = new Map(); // url -> {status, code, ms, at, name, group, host}
let playlistAt = null, playlistError = null, rounds = 0, probing = false;
const startedAt = new Date().toISOString();

function parsePlaylist(text) {
  const out = []; let meta = null;
  for (const line of text.split(/\r?\n/)) {
    const l = line.trim();
    if (l.startsWith('#EXTINF')) {
      const group = (l.match(/group-title="([^"]*)"/) || [])[1] || '';
      const name = l.slice(l.lastIndexOf(',') + 1).trim();
      meta = { name, group, ua: '' };
    } else if (l.startsWith('#EXTVLCOPT:http-user-agent=') && meta) {
      meta.ua = l.split('=').slice(1).join('=').trim();
    } else if (l && !l.startsWith('#') && meta) {
      out.push({ ...meta, url: l }); meta = null;
    }
  }
  return out;
}

async function loadPlaylist() {
  try {
    let text;
    if (PLAYLIST_FILE) text = fs.readFileSync(PLAYLIST_FILE, 'utf8');
    else if (PLAYLIST_URL) {
      const r = await fetch(PLAYLIST_URL, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error('playlist http ' + r.status);
      text = await r.text();
    } else { playlistError = 'PLAYLIST_URL not set'; return; }
    const parsed = parsePlaylist(text);
    if (parsed.length) { entries = parsed; cursor = 0; }
    playlistAt = new Date().toISOString(); playlistError = null;
    console.log(`playlist loaded: ${entries.length} entries`);
  } catch (e) {
    playlistError = String(e.message || e);
    console.log('playlist load failed:', playlistError);
  }
}

function classify(entry, code, err) {
  let u; try { u = new URL(entry.url); } catch { return 'unjudgeable'; }
  if (!/^https?:$/.test(u.protocol)) return 'unjudgeable';
  if (SKIP_PATTERNS.some(p => u.hostname.toLowerCase().includes(p))) return 'unjudgeable';
  if (code >= 200 && code < 400) return 'ok';
  if ([401, 403, 451].includes(code)) return 'unjudgeable'; // geo/auth walls overseas
  return 'suspect'; // 404/5xx/timeout/etc from overseas: suspect only, never dead
}

async function probe(entry) {
  const t0 = Date.now(); let code = 0, err = '';
  let host = ''; try { host = new URL(entry.url).hostname; } catch {}
  const pre = classify(entry, 0, null);
  if (pre === 'unjudgeable' && (!/^https?:\/\//i.test(entry.url) ||
      SKIP_PATTERNS.some(p => host.toLowerCase().includes(p)))) {
    results.set(entry.url, { status: 'unjudgeable', code: 0, ms: 0,
      at: new Date().toISOString(), name: entry.name, group: entry.group, host });
    return;
  }
  try {
    const r = await fetch(entry.url, {
      method: 'GET', redirect: 'follow',
      headers: { Range: 'bytes=0-2047',
        'User-Agent': entry.ua || 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    code = r.status;
    try { await r.body?.cancel(); } catch {}
  } catch (e) { err = e.name === 'TimeoutError' ? 'timeout' : 'network'; }
  results.set(entry.url, { status: classify(entry, code, err), code, err,
    ms: Date.now() - t0, at: new Date().toISOString(),
    name: entry.name, group: entry.group, host });
}

async function round() {
  if (probing || !entries.length) return;
  probing = true; rounds++;
  const batch = [];
  for (let i = 0; i < Math.min(BATCH, entries.length); i++)
    batch.push(entries[(cursor + i) % entries.length]);
  cursor = (cursor + batch.length) % entries.length;
  let idx = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (idx < batch.length) await probe(batch[idx++]);
  }));
  probing = false;
  const s = summary();
  console.log(`round ${rounds}: probed=${s.probed}/${s.total} ok=${s.ok} suspect=${s.suspect} unjudgeable=${s.unjudgeable}`);
  try { fs.writeFileSync(STATE_FILE, JSON.stringify({ at: new Date().toISOString(), summary: s })); } catch {}
}

function summary() {
  let ok = 0, suspect = 0, unjudgeable = 0;
  for (const r of results.values())
    r.status === 'ok' ? ok++ : r.status === 'suspect' ? suspect++ : unjudgeable++;
  return { total: entries.length, probed: results.size, ok, suspect, unjudgeable,
    cursor, rounds, playlistAt, playlistError, startedAt,
    config: { batch: BATCH, intervalMs: INTERVAL_MS, concurrency: CONCURRENCY, timeoutMs: TIMEOUT_MS } };
}

const server = http.createServer((req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj, null, 1)); };
  const path = req.url.split('?')[0];
  if (path === '/health') return send(200, { ok: true, ...summary() });
  if (path === '/status') return send(200, summary());
  if (path === '/suspects') { // names/hosts only — never full URLs (token safety)
    const list = [...results.values()].filter(r => r.status === 'suspect')
      .map(({ name, group, host, code, err, at }) => ({ name, group, host, code, err, at }));
    return send(200, { count: list.length, note: 'overseas suspect only, not judged dead', list: list.slice(0, 500) });
  }
  if (path === '/') return send(200, { service: 'altare-verifier', endpoints: ['/health', '/status', '/suspects'] });
  send(404, { error: 'not found' });
});

server.listen(PORT, '0.0.0.0', async () => {
  console.log('altare-verifier listening on', PORT);
  await loadPlaylist();
  await round();
  setInterval(round, INTERVAL_MS);
  setInterval(loadPlaylist, REFRESH_MS);
});
