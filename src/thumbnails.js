// Async server-side thumbnail generator using system headless Chromium.
//
// Each capture runs in a single-concurrency queue against an ephemeral loopback
// server that exposes ONLY the target artifact version (no /api/*, no tokens,
// no other artifacts). Chromium is configured with a dead proxy and
// --proxy-bypass-list=<-loopback>;127.0.0.1:<port> so untrusted page JS cannot
// reach external hosts, tailnet peers, or other localhost services.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { accessSync, constants as FS } from 'node:fs';
import { mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream';
import { tmpdir } from 'node:os';
import { extname, join, delimiter } from 'node:path';

export const WEB_THUMBNAIL_KINDS = new Set(['html', 'site', 'markdown', 'text']);
export const THUMBNAIL_KINDS = new Set([...WEB_THUMBNAIL_KINDS, 'pdf']);
export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_THUMB_BYTES = 5 * 1024 * 1024;
const MAX_THUMB_DIM = 2560;

const CHROMIUM_NAMES = ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'];
const CHROMIUM_PATHS = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];
const PDFTOPPM_PATHS = ['/usr/bin/pdftoppm', '/usr/local/bin/pdftoppm', '/opt/homebrew/bin/pdftoppm'];

function isExecutable(p) {
  try {
    accessSync(p, FS.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Locate a usable Chromium binary, or null if none is installed. */
export function findChromium(explicitPath = '') {
  if (explicitPath) return isExecutable(explicitPath) ? explicitPath : null;
  const pathDirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const name of CHROMIUM_NAMES) {
    for (const dir of pathDirs) {
      const candidate = join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  for (const candidate of CHROMIUM_PATHS) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** Locate `pdftoppm` (from poppler-utils) for PDF thumbnails, or null if not installed. */
export function findPdftoppm() {
  const pathDirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, 'pdftoppm');
    if (isExecutable(candidate)) return candidate;
  }
  for (const candidate of PDFTOPPM_PATHS) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function encodePath(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}

/** Serve a single artifact version on an ephemeral loopback port for Chromium to screenshot. */
async function startIsolatedServer({ store, meta, version, viewerPage, mime }) {
  const srv = createServer(async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let rel = url.pathname.replace(/^\/+/, '');
      try {
        rel = rel.split('/').map(decodeURIComponent).join('/');
      } catch {
        res.writeHead(400).end();
        return;
      }
      const trailingSlash = rel.endsWith('/');
      if (trailingSlash) rel = rel.slice(0, -1);

      if (rel === '') {
        if (['markdown', 'text'].includes(version.kind)) {
          const html = await viewerPage(meta, version);
          if (!html) { res.writeHead(404).end(); return; }
          const buf = Buffer.from(html);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(buf.length) });
          res.end(req.method === 'HEAD' ? undefined : buf);
          return;
        }
        if (version.entry.includes('/')) {
          res.writeHead(302, { Location: `/${encodePath(version.entry)}${url.search}` }).end();
          return;
        }
      }

      const file = await store.resolveFile(meta.id, version.n, rel);
      if (!file) { res.writeHead(404).end(); return; }
      if (file.viaDir && !trailingSlash) {
        res.writeHead(301, { Location: `/${encodePath(rel)}/${url.search}` }).end();
        return;
      }
      let fh;
      try {
        fh = await open(file.path, FS.O_RDONLY | FS.O_NOFOLLOW);
      } catch {
        res.writeHead(404).end();
        return;
      }
      const type = mime[extname(file.path).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': String(file.size) });
      if (req.method === 'HEAD' || file.size === 0) {
        await fh.close();
        res.end();
        return;
      }
      pipeline(fh.createReadStream({ autoClose: true }), res, () => {});
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: srv.address().port,
    close: () => new Promise((resolve) => {
      srv.closeAllConnections?.();
      srv.close(() => resolve());
    }),
  };
}

function killTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch { /* already exited */ }
}

/** Minimal allowlisted environment so secrets in process.env are never passed to renderers. */
function childEnv(tmp) {
  return {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG || 'C.UTF-8',
    HOME: tmp,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: join(tmp, 'config'),
    XDG_CACHE_HOME: join(tmp, 'cache'),
  };
}

async function readValidatedPng(path, label) {
  const st = await stat(path);
  if (st.size < 24 || st.size > MAX_THUMB_BYTES) {
    throw new Error(`${label} produced an out-of-bounds PNG (${st.size} bytes)`);
  }
  const buf = await readFile(path);
  if (!buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    throw new Error(`${label} did not produce a valid PNG`);
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width < 1 || height < 1 || width > MAX_THUMB_DIM || height > MAX_THUMB_DIM) {
    throw new Error(`${label} produced invalid PNG dimensions (${width}x${height})`);
  }
  return buf;
}

/** Run a subprocess with timeout and AbortSignal support, killing its process group on failure. */
function runProcess(bin, args, { timeoutMs, signal, env, label }) {
  if (signal?.aborted) return Promise.reject(new Error('thumbnail capture aborted'));
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: process.platform !== 'win32',
      env,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });

    let settled = false;
    let pendingErr = null;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killWait);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(stderr);
    };

    let killWait = null;
    const abortWith = (err) => {
      if (pendingErr || settled) return;
      pendingErr = err;
      killTree(child);
      // Wait briefly for the child to exit so temp dir cleanup does not race with it.
      killWait = setTimeout(() => finish(err), 1000);
      killWait.unref();
    };

    const onAbort = () => abortWith(new Error('thumbnail capture aborted'));
    const timer = setTimeout(() => abortWith(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref();

    child.on('error', (err) => finish(pendingErr ?? err));
    child.on('close', (code) => {
      if (pendingErr) finish(pendingErr);
      else if (code === 0) finish();
      else finish(new Error(`${label} exited with code ${code}${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}`));
    });

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Capture a 1280x800 PNG screenshot of a single artifact version using headless Chromium. */
export async function captureThumbnail({ chromiumPath, store, meta, version, viewerPage, mime, timeoutMs = 10000, signal }) {
  if (signal?.aborted) throw new Error('thumbnail capture aborted');
  const tmp = await mkdtemp(join(tmpdir(), 'ta-thumb-'));
  const out = join(tmp, 'thumb.png');
  const profile = join(tmp, 'profile');
  const iso = await startIsolatedServer({ store, meta, version, viewerPage, mime });

  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--mute-audio',
    '--hide-scrollbars',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    `--user-data-dir=${profile}`,
    '--proxy-server=http://127.0.0.1:1',
    `--proxy-bypass-list=<-loopback>;127.0.0.1:${iso.port}`,
    '--window-size=1280,800',
    '--virtual-time-budget=2000',
    `--screenshot=${out}`,
    `http://127.0.0.1:${iso.port}/`,
  ];

  try {
    const stderr = await runProcess(chromiumPath, args, {
      timeoutMs,
      signal,
      label: 'chromium',
      env: childEnv(tmp),
    });
    try {
      return await readValidatedPng(out, 'chromium');
    } catch (e) {
      const hint = lastErrorLine(stderr);
      throw hint ? new Error(`${e.message} (chromium stderr: ${hint})`) : e;
    }
  } finally {
    await iso.close();
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Render page 1 of a PDF artifact to a bounded PNG (max 1280px on either axis) using pdftoppm. */
export async function capturePdfThumbnail({ pdftoppmPath, store, meta, version, timeoutMs = 10000, signal }) {
  if (signal?.aborted) throw new Error('thumbnail capture aborted');
  const file = await store.resolveFile(meta.id, version.n, version.entry);
  if (!file) throw new Error('pdf file missing');
  const tmp = await mkdtemp(join(tmpdir(), 'ta-pdfthumb-'));
  const prefix = join(tmp, 'page');
  try {
    const stderr = await runProcess(
      pdftoppmPath,
      ['-png', '-f', '1', '-l', '1', '-singlefile', '-scale-to', '1280', file.path, prefix],
      { timeoutMs, signal, label: 'pdftoppm', env: childEnv(tmp) },
    );
    try {
      return await readValidatedPng(`${prefix}.png`, 'pdftoppm');
    } catch (e) {
      const hint = lastErrorLine(stderr);
      throw hint ? new Error(`${e.message} (pdftoppm stderr: ${hint})`) : e;
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

function lastErrorLine(stderr) {
  if (!stderr) return '';
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  const errLine = [...lines].reverse().find((l) => /ERROR:|Page load failed|Permission denied|fatal/i.test(l));
  return (errLine || lines.at(-1) || '').slice(0, 240);
}

export class Thumbnailer {
  constructor({
    mode = 'auto', chromiumPath = '', timeoutMs = 10000, store, viewerPage, mime, log = () => {},
    capture = captureThumbnail, capturePdf = capturePdfThumbnail,
  }) {
    this.mode = mode;
    this.timeoutMs = timeoutMs;
    this.store = store;
    this.viewerPage = viewerPage;
    this.mime = mime;
    this.log = log;
    this.capture = capture;
    this.capturePdf = capturePdf;

    if (mode === 'off') {
      this.bin = null;
      this.pdftoppm = null;
      this.enabled = false;
    } else {
      this.bin = capture !== captureThumbnail ? (chromiumPath || 'custom') : findChromium(chromiumPath);
      this.pdftoppm = capturePdf !== capturePdfThumbnail ? 'custom' : findPdftoppm();
      this.enabled = !!(this.bin || this.pdftoppm);
      if (mode === 'on' && !this.bin && !this.pdftoppm) {
        log('warn', 'thumbnails enabled but neither Chromium nor pdftoppm found; falling back to icons', { chromiumPath: chromiumPath || null });
      } else if (this.enabled) {
        log('info', 'thumbnails enabled', { chromium: this.bin, pdftoppm: this.pdftoppm });
      }
    }

    this.queue = [];
    this.queued = new Set();
    this.running = null;
    this.abort = null;
    this.closed = false;
    this.idleWaiters = [];
  }

  canRender(kind) {
    if (!this.enabled) return false;
    if (kind === 'pdf') return !!this.pdftoppm;
    return WEB_THUMBNAIL_KINDS.has(kind) && !!this.bin;
  }

  enqueue(id, n) {
    if (!this.enabled || this.closed) return;
    const found = this.store.lookup(id);
    if (found.state !== 'live') return;
    const version = found.meta.versions.find((v) => v.n === n);
    if (!version || !this.canRender(version.kind)) return;
    if (this.store.hasThumb(id, n)) return;
    const key = `${id}/${n}`;
    if (this.queued.has(key)) return;
    this.queued.add(key);
    this.queue.push({ id, n, key });
    if (!this.running) this.running = this.#drain();
  }

  /** Queue thumbnails for any live artifacts whose latest version does not have one yet. */
  backfill() {
    if (!this.enabled || this.closed) return;
    for (const meta of this.store.list()) {
      this.enqueue(meta.id, meta.current);
    }
  }

  waitIdle() {
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  async close() {
    this.closed = true;
    this.queue.length = 0;
    this.queued.clear();
    this.abort?.abort();
    await this.running;
  }

  async #drain() {
    try {
      while (!this.closed && this.queue.length > 0) {
        const job = this.queue.shift();
        try {
          const found = this.store.lookup(job.id);
          if (found.state !== 'live') continue;
          const version = found.meta.versions.find((v) => v.n === job.n);
          if (!version || !this.canRender(version.kind) || this.store.hasThumb(job.id, job.n)) continue;

          const ac = new AbortController();
          this.abort = ac;
          const started = Date.now();
          const png = version.kind === 'pdf'
            ? await this.capturePdf({
              pdftoppmPath: this.pdftoppm,
              store: this.store,
              meta: found.meta,
              version,
              timeoutMs: this.timeoutMs,
              signal: ac.signal,
            })
            : await this.capture({
              chromiumPath: this.bin,
              store: this.store,
              meta: found.meta,
              version,
              viewerPage: this.viewerPage,
              mime: this.mime,
              timeoutMs: this.timeoutMs,
              signal: ac.signal,
            });
          this.abort = null;
          if (this.closed) break;
          await this.store.saveThumb(job.id, job.n, png);
          this.log('debug', 'thumbnail generated', { id: job.id, version: job.n, bytes: png.length, ms: Date.now() - started });
        } catch (err) {
          this.abort = null;
          if (!this.closed) {
            this.log('warn', 'thumbnail generation failed', { id: job.id, version: job.n, error: err.message });
          }
        } finally {
          this.queued.delete(job.key);
        }
      }
    } finally {
      this.running = null;
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }
}
