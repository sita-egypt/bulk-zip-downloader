// Bulk Zip Downloader - zero dependencies. Run: node server.js  (then open http://localhost:3939)
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 3939;
const HOST = '127.0.0.1';
const jobs = new Map(); // id -> job
const clients = new Set();
let nextId = 1;

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

function publicJob(j) {
  const { req, ...rest } = j;
  return rest;
}
function broadcast(j) {
  const data = `data: ${JSON.stringify(publicJob(j))}\n\n`;
  for (const c of clients) c.write(data);
}
function update(j, patch) {
  Object.assign(j, patch);
  broadcast(j);
}

function parseLines(text, defaultTarget, filename) {
  // Each line: "domain"  |  "domain, C:\\path"  |  "https://full/url.zip [, C:\\path]"
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(\S+?)(?:\s*[,|;\t]\s*(.+))?$/) || [];
    let [, target, folder] = m;
    if (!target) { out.push({ error: `Can't read line: ${line}` }); continue; }
    let url;
    let name;
    if (/^https?:\/\//i.test(target)) {
      try { url = new URL(target); } catch { out.push({ label: target, error: 'Invalid URL' }); continue; }
      name = url.hostname;
    } else {
      target = target.replace(/\/+$/, '');
      if (!DOMAIN_RE.test(target)) { out.push({ label: target, error: 'Invalid domain' }); continue; }
      name = target;
      url = new URL(`https://${target}/${encodeURIComponent(filename)}`);
    }
    const root = (folder || defaultTarget || '').trim().replace(/^"|"$/g, '');
    if (!root) { out.push({ label: name, error: 'No target location' }); continue; }
    out.push({
      label: name,
      url: url.toString(),
      // folder given per line = used as-is; global target = a sub-folder named after the domain
      dir: folder ? root : path.join(root, name),
      file: path.basename(decodeURIComponent(url.pathname)) || filename,
    });
  }
  return out;
}

function startJob(j, opts) {
  const finalPath = path.join(j.dir, j.file);
  if (opts.skipExisting && fs.existsSync(finalPath)) {
    const size = fs.statSync(finalPath).size;
    return update(j, { status: 'skipped', message: 'Already exists', received: size, total: size });
  }
  try { fs.mkdirSync(j.dir, { recursive: true }); } catch (e) {
    return update(j, { status: 'failed', message: `Cannot create folder: ${e.message}` });
  }
  const part = finalPath + '.part';
  update(j, { status: 'connecting', message: 'Waiting for server…' });
  let redirects = 0;

  const go = (urlStr) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.get(u, { headers: { 'User-Agent': 'BulkZipDownloader/1.0' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (++redirects > 8) return update(j, { status: 'failed', message: 'Too many redirects' });
        return go(new URL(res.headers.location, u).toString());
      }
      if (res.statusCode !== 200) {
        res.resume();
        return update(j, { status: 'failed', message: `HTTP ${res.statusCode}` });
      }
      const total = Number(res.headers['content-length']) || 0;
      const out = fs.createWriteStream(part);
      let received = 0, last = 0, firstBytes = null;
      const t0 = Date.now();
      update(j, { status: 'downloading', total, received: 0, message: '' });
      res.on('data', (chunk) => {
        if (firstBytes === null) firstBytes = chunk.subarray(0, 2);
        received += chunk.length;
        const now = Date.now();
        if (now - last > 250) {
          last = now;
          update(j, { received, speed: received / ((now - t0) / 1000) });
        }
      });
      res.pipe(out);
      out.on('finish', () => {
        if (j.status === 'cancelled') return;
        const isZip = firstBytes && firstBytes[0] === 0x50 && firstBytes[1] === 0x4b;
        if (!received || (opts.requireZip && !isZip)) {
          fs.rm(part, () => {});
          return update(j, { status: 'failed', message: received ? 'Not a zip file' : 'Empty response' });
        }
        if (total && received < total) {
          fs.rm(part, () => {});
          return update(j, { status: 'failed', message: 'Incomplete download' });
        }
        try {
          fs.renameSync(part, finalPath);
          update(j, { status: 'done', received, total: received, message: '', speed: 0 });
        } catch (e) {
          update(j, { status: 'failed', message: `Cannot save: ${e.message}` });
        }
      });
      const fail = (e) => {
        if (j.status === 'cancelled') return;
        out.destroy();
        fs.rm(part, () => {});
        update(j, { status: 'failed', message: e.message });
      };
      res.on('error', fail);
      res.on('aborted', () => fail(new Error('Connection lost')));
      out.on('error', fail);
    });
    req.setTimeout(0);
    req.on('error', (e) => {
      if (j.status !== 'cancelled') update(j, { status: 'failed', message: e.code || e.message });
    });
    j.req = req;
  };
  go(j.url);
}

// Simple queue with concurrency
const queue = [];
let running = 0;
let concurrency = 2;
function pump() {
  while (running < concurrency && queue.length) {
    const { j, opts } = queue.shift();
    if (j.status === 'cancelled') continue;
    running++;
    startJob(j, opts);
    const check = setInterval(() => {
      if (['done', 'failed', 'skipped', 'cancelled'].includes(j.status)) {
        clearInterval(check);
        running--;
        pump();
      }
    }, 300);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e6) { reject(new Error('Too large')); req.destroy(); } });
    req.on('end', () => resolve(b));
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  // Only accept requests addressed to localhost (blocks DNS-rebinding / cross-site calls)
  const host = (req.headers.host || '').split(':')[0];
  if (!['localhost', '127.0.0.1'].includes(host)) { res.writeHead(403); return res.end('Forbidden'); }
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    if (origin && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) { res.writeHead(403); return res.end('Forbidden'); }
  }
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
  }
  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    for (const j of jobs.values()) res.write(`data: ${JSON.stringify(publicJob(j))}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/start') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'Bad JSON' }); }
    const filename = (body.filename || 'FTP.zip').replace(/[\\/]/g, '');
    concurrency = Math.min(Math.max(parseInt(body.concurrency) || 2, 1), 8);
    const opts = { skipExisting: body.skipExisting !== false, requireZip: body.requireZip !== false };
    const parsed = parseLines(String(body.list || ''), String(body.target || ''), filename);
    for (const p of parsed) {
      const j = p.error
        ? { id: nextId++, label: p.label || '?', status: 'failed', message: p.error, received: 0, total: 0 }
        : { id: nextId++, label: p.label, url: p.url, dir: p.dir, file: p.file, status: 'queued', message: '', received: 0, total: 0 };
      jobs.set(j.id, j);
      broadcast(j);
      if (!p.error) queue.push({ j, opts });
    }
    pump();
    return json(res, 200, { added: parsed.length });
  }
  if (req.method === 'POST' && url.pathname === '/api/cancel') {
    const body = JSON.parse((await readBody(req)) || '{}');
    for (const j of jobs.values()) {
      if ((body.id === 'all' || j.id === body.id) && ['queued', 'connecting', 'downloading'].includes(j.status)) {
        update(j, { status: 'cancelled', message: 'Cancelled' });
        if (j.req) j.req.destroy();
        if (j.dir) fs.rm(path.join(j.dir, j.file + '.part'), () => {});
      }
    }
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/api/clear') {
    for (const [id, j] of jobs) if (['done', 'failed', 'skipped', 'cancelled'].includes(j.status)) jobs.delete(id);
    const data = `data: ${JSON.stringify({ reset: true, ids: [...jobs.keys()] })}\n\n`;
    for (const c of clients) c.write(data);
    return json(res, 200, { ok: true });
  }
  res.writeHead(404); res.end('Not found');
});

server.listen(PORT, HOST, () => console.log(`Bulk Zip Downloader running at http://localhost:${PORT}`));
