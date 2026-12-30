// Bulk Zip Downloader - zero dependencies. Run: node server.js  (then open http://localhost:3939)
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const net = require('net');
const dns = require('dns');
const { URL } = require('url');

const PORT = process.env.PORT || 3939;
// Default: this PC only. For a phone or server set BZD_HOST=0.0.0.0, BZD_DIR=<download folder>
// and (recommended) BZD_ALLOW=<your network, e.g. 192.168.1.0/24>.
const HOST = process.env.BZD_HOST || '127.0.0.1';
const LAN_MODE = !['127.0.0.1', 'localhost', '::1'].includes(HOST);
// Server mode: every download goes under ROOT/<domain>/, whatever the page asks for, and the
// finished files can be downloaded from the page. Required when the app is open to the network.
const ROOT = process.env.BZD_DIR ? path.resolve(process.env.BZD_DIR) : null;
if (ROOT && ROOT === path.parse(ROOT).root) { console.error('BZD_DIR must be a folder, not the drive root.'); process.exit(1); }
if (LAN_MODE && !ROOT) { console.error('BZD_HOST opens the app to the network, so BZD_DIR (the folder downloads go into) must be set too.'); process.exit(1); }

function ipToInt(ip) { return ip.split('.').reduce((a, o) => a * 256 + Number(o), 0); }
function parseCidr(s) {
  const [ip, bits = '32'] = s.split('/');
  const n = Number(bits);
  if (!net.isIPv4(ip) || !(n >= 0 && n <= 32)) { console.error(`BZD_ALLOW: ignoring "${s}"`); return null; }
  return { base: ipToInt(ip), bits: n };
}
function inCidr(ip, c) {
  const div = 2 ** (32 - c.bits);
  return Math.floor(ipToInt(ip) / div) === Math.floor(c.base / div);
}
// Who may open the page when it is open to the network (this machine always may).
const ALLOW = (process.env.BZD_ALLOW || '10.0.0.0/8,172.16.0.0/12,192.168.0.0/16').split(',').map((s) => s.trim()).filter(Boolean).map(parseCidr).filter(Boolean);
function clientAllowed(addr) {
  addr = String(addr || '').replace(/^::ffff:/, '');
  if (addr === '::1' || addr === '127.0.0.1') return true;
  return net.isIPv4(addr) && ALLOW.some((c) => inCidr(addr, c));
}
// Server mode never fetches from this machine or the local network (the page could otherwise be used to probe it).
function isPrivateIp(ip) {
  ip = String(ip).replace(/^::ffff:/, '');
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  const l = ip.toLowerCase();
  return l === '::' || l === '::1' || l.startsWith('fc') || l.startsWith('fd') || /^fe[89ab]/.test(l) || l.startsWith('::ffff:');
}
function safeLookup(hostname, options, cb) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return cb(err);
    const list = Array.isArray(address) ? address.map((a) => a.address) : [address];
    if (list.some(isPrivateIp)) return cb(new Error('Blocked: that address is on a private network'));
    cb(null, address, family);
  });
}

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
    if (ROOT) {
      if (folder) { out.push({ label: name, error: 'Custom folders are turned off on this server' }); continue; }
    } else if (!root) { out.push({ label: name, error: 'No target location' }); continue; }
    let file = '';
    try { file = path.basename(decodeURIComponent(url.pathname)); } catch { /* bad %-escape: use the default name */ }
    file = file.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
    if (!file || /^\.+$/.test(file)) file = filename;
    const safeName = ROOT ? name.replace(/[^a-z0-9.-]/gi, '_') : name;
    if (ROOT && (!safeName || /^\.+$/.test(safeName))) { out.push({ label: name, error: 'Invalid host name' }); continue; }
    out.push({
      label: name,
      url: url.toString(),
      // server mode: always ROOT/<domain>. Otherwise a folder given per line is used as-is;
      // the global target gets a sub-folder named after the domain
      dir: ROOT ? path.join(ROOT, safeName) : (folder ? root : path.join(root, name)),
      file,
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
    const bare = u.hostname.replace(/^\[|\]$/g, '');
    if (ROOT && net.isIP(bare) && isPrivateIp(bare)) return update(j, { status: 'failed', message: 'Blocked: that address is on a private network' });
    const req = lib.get(u, { headers: { 'User-Agent': 'BulkZipDownloader/1.0' }, ...(ROOT ? { lookup: safeLookup } : {}) }, (res) => {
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

function listFiles() {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return out; }
  for (const d of dirs) {
    let files = [];
    try {
      files = fs.readdirSync(path.join(ROOT, d.name), { withFileTypes: true })
        .filter((f) => f.isFile() && !f.name.endsWith('.part'))
        .map((f) => { const st = fs.statSync(path.join(ROOT, d.name, f.name)); return { name: f.name, size: st.size, mtime: st.mtimeMs }; });
    } catch { /* unreadable folder: skip */ }
    if (files.length) out.push({ name: d.name, files });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
function sendFile(res, rel) {
  let p;
  try { p = path.resolve(ROOT, decodeURIComponent(rel)); } catch { res.writeHead(400); return res.end('Bad path'); }
  if (!p.startsWith(ROOT + path.sep) || p.endsWith('.part')) { res.writeHead(403); return res.end('Forbidden'); }
  let st;
  try { st = fs.statSync(p); } catch { res.writeHead(404); return res.end('Not found'); }
  if (!st.isFile()) { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': st.size,
    'Content-Disposition': `attachment; filename="${path.basename(p).replace(/["\r\n]/g, '_')}"`,
  });
  fs.createReadStream(p).pipe(res);
}

const server = http.createServer(async (req, res) => {
  // Open to the network: only the allowed addresses (this machine always may)
  if (LAN_MODE && !clientAllowed(req.socket.remoteAddress)) { res.writeHead(403); return res.end('Forbidden'); }
  // Only accept requests addressed to localhost, or (when open to the network) a plain IP address.
  // A made-up host name could be a DNS-rebinding attack; this blocks it and cross-site calls.
  const hostHeader = req.headers.host || '';
  const host = hostHeader.startsWith('[') ? hostHeader.slice(1, hostHeader.indexOf(']')) : hostHeader.split(':')[0];
  if (!(['localhost', '127.0.0.1'].includes(host) || (LAN_MODE && net.isIP(host)))) { res.writeHead(403); return res.end('Forbidden'); }
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    if (origin) {
      let ok = false;
      try { ok = LAN_MODE ? new URL(origin).host === hostHeader : /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin); } catch { /* bad Origin */ }
      if (!ok) { res.writeHead(403); return res.end('Forbidden'); }
    }
  }
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/api/config') return json(res, 200, { serverMode: !!ROOT });
  if (ROOT && req.method === 'GET' && url.pathname === '/api/files') return json(res, 200, { domains: listFiles() });
  if (ROOT && req.method === 'GET' && url.pathname.startsWith('/files/')) return sendFile(res, url.pathname.slice(7));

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

server.listen(PORT, HOST, () => {
  console.log(`Bulk Zip Downloader running at http://localhost:${PORT}`);
  if (ROOT) console.log(`Server mode: downloads go to ${ROOT}` + (LAN_MODE ? `; open to ${ALLOW.length ? process.env.BZD_ALLOW || 'private networks' : 'this machine only'}` : ''));
});
