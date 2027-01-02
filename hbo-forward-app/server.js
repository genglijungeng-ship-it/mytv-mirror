// Generic HLS forwarder, upstream and slugs via env.
const http = require('http');
const { Readable } = require('stream');
const PORT = process.env.PORT || 3000;
const KEY = process.env.ACCESS_KEY || '';
const ALLOW = new Set((process.env.SLUGS||'').split(',').filter(Boolean));
const UPSTREAM = process.env.UPSTREAM || '';
const SEG_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.ts$/;

async function fetchUp(path, headers) {
  const resp = await fetch(UPSTREAM + path, { headers, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  return { statusCode: resp.status, headers: Object.fromEntries(resp.headers.entries()), rawBody: resp.body, get body() { return this.rawBody ? Readable.fromWeb(this.rawBody) : null; }, text: () => resp.text() };
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end('method not allowed'); }
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts.length === 1 && parts[0] === 'health') { res.writeHead(200, {'content-type':'text/plain'}); return res.end('ok'); }
    let slug, file;
    if (KEY) {
      if (parts.length !== 3 || parts[0] !== KEY) { res.writeHead(404); return res.end('not found'); }
      [, slug, file] = parts;
    } else {
      if (parts.length !== 2) { res.writeHead(404); return res.end('not found'); }
      [slug, file] = parts;
    }
    if (!ALLOW.has(slug)) { res.writeHead(404); return res.end('not found'); }
    const isPlaylist = file === 'playlist.m3u8';
    if (!isPlaylist && !SEG_RE.test(file)) { res.writeHead(404); return res.end('not found'); }
    const headers = { 'user-agent': 'Mozilla/5.0', 'accept': '*/*' };
    if (req.headers.range && !isPlaylist) headers.range = req.headers.range;
    const up = await fetchUp(`/${slug}/${file}`, headers);
    if (up.statusCode !== 200 && up.statusCode !== 206) {
      if (up.body) up.body.resume(); res.writeHead(502); return res.end('upstream ' + up.statusCode);
    }
    if (isPlaylist) {
      const text = await up.text();
      if (!text.startsWith('#EXTM3U')) { res.writeHead(502); return res.end('upstream not a playlist'); }
      const prefix = KEY ? `/${KEY}/${slug}/` : `/${slug}/`;
      const rewritten = text.split(/\r?\n/).map(line => {
        const t = line.trim();
        if (!t) return line;
        if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (m, uri) => {
          const base = uri.split('/').pop().split('?')[0];
          return SEG_RE.test(base) ? `URI="${prefix}${base}"` : m;
        });
        const base = t.split('/').pop().split('?')[0];
        return SEG_RE.test(base) ? prefix + base : line;
      }).join('\n');
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
      return res.end(req.method === 'HEAD' ? undefined : rewritten);
    }
    const out = { 'content-type': 'video/mp2t', 'cache-control': 'public, max-age=60', 'access-control-allow-origin': '*' };
    for (const h of ['content-length','content-range','accept-ranges']) if (up.headers[h]) out[h] = up.headers[h];
    res.writeHead(up.statusCode, out);
    if (req.method === 'HEAD') { if (up.body) up.body.resume(); return res.end(); }
    up.body.pipe(res);
  } catch (e) { console.error('ERR', e && e.message, e && e.cause && e.cause.message);
    if (!res.headersSent) res.writeHead(502);
    res.end('upstream fetch failed');
  }
});
server.listen(PORT, () => console.log('listening', PORT));
