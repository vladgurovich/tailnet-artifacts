import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startServer, tempDir, testConfig, file } from './helpers.js';
import { createApp } from '../src/server.js';
import { publish } from '../src/cli/client.js';
import { findChromium, findPdftoppm } from '../src/thumbnails.js';

// Minimal valid 1x1 PNG (67 bytes)
const FAKE_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489'
  + '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

// Self-contained minimal valid 1-page PDF (Letter 612x792) with a visible rectangle + text.
function minimalPdf() {
  const parts = [];
  const offsets = [0];
  let len = 0;
  const push = (s) => { parts.push(s); len += Buffer.byteLength(s); };
  const obj = (n, body) => { offsets[n] = len; push(`${n} 0 obj\n${body}\nendobj\n`); };
  push('%PDF-1.4\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>');
  const stream = '0.2 0.4 0.8 rg 72 600 468 120 re f\n';
  obj(4, `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`);
  const xref = len;
  push(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (let i = 1; i < offsets.length; i++) {
    push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.from(parts.join(''));
}

test('config validates thumbnails mode and timeout', () => {
  const cfg = testConfig('/tmp/x', { thumbnails: 'on', thumbnailTimeout: '15s', chromiumPath: '/usr/bin/chromium' });
  assert.equal(cfg.thumbnails, 'on');
  assert.equal(cfg.thumbnailTimeoutMs, 15000);
  assert.equal(cfg.chromiumPath, '/usr/bin/chromium');
  assert.throws(() => testConfig('/tmp/x', { thumbnails: 'maybe' }), /invalid thumbnails mode/);
});

test('thumbnails: generated on publish, served with ETag, rendered in gallery, and cleaned on delete', async () => {
  const captured = [];
  const s = await startServer(
    { thumbnails: 'on' },
    {
      captureThumbnail: async ({ meta, version }) => {
        captured.push(`${meta.id}/v${version.n}/${version.kind}`);
        return FAKE_PNG;
      },
      capturePdfThumbnail: async ({ meta, version }) => {
        captured.push(`${meta.id}/v${version.n}/${version.kind}`);
        return FAKE_PNG;
      },
    },
  );
  try {
    const htmlArt = await publish({ url: s.base, token: s.token, files: [file('page.html', '<h1>Hi</h1>')], options: { name: 'HTML card' } });
    const imgArt = await publish({ url: s.base, token: s.token, files: [file('pic.png', FAKE_PNG)], options: { name: 'Image card' } });
    const pdfArt = await publish({ url: s.base, token: s.token, files: [file('doc.pdf', '%PDF-1.4\n')], options: { name: 'PDF card' } });
    const mdArt = await publish({ url: s.base, token: s.token, files: [file('readme.md', '# Hello')], options: { name: 'Markdown card' } });
    const binArt = await publish({ url: s.base, token: s.token, files: [file('archive.zip', 'PK\x03\x04')], options: { name: 'Zip card' } });

    await s.app.thumbnails.waitIdle();

    assert.deepEqual(captured, [
      `${htmlArt.id}/v1/html`,
      `${pdfArt.id}/v1/pdf`,
      `${mdArt.id}/v1/markdown`,
    ]);

    // Thumb endpoint returns PNG + ETag + 304
    const res = await fetch(`${s.base}/a/${htmlArt.id}/thumb/1.png`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const etag = res.headers.get('etag');
    assert.ok(etag);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), FAKE_PNG);

    const res304 = await fetch(`${s.base}/a/${htmlArt.id}/thumb/1.png`, { headers: { 'If-None-Match': etag } });
    assert.equal(res304.status, 304);

    // Non-existent thumb returns 404
    assert.equal((await fetch(`${s.base}/a/${binArt.id}/thumb/1.png`)).status, 404);
    assert.equal((await fetch(`${s.base}/a/does-not-exist/thumb/1.png`)).status, 404);

    // Gallery renders <img> with fallback icon data attribute and decorative thumb link
    const gallery = await (await fetch(`${s.base}/`)).text();
    assert.match(gallery, new RegExp(`tabindex="-1" aria-hidden="true"><img loading="lazy" alt="" src="${s.base}/a/${htmlArt.id}/thumb/1\\.png" class="page-thumb" data-fallback-icon=`));
    assert.match(gallery, new RegExp(`<img loading="lazy" alt="" src="${s.base}/a/${pdfArt.id}/thumb/1\\.png"`));
    assert.match(gallery, new RegExp(`<img loading="lazy" alt="" src="${s.base}/a/${mdArt.id}/thumb/1\\.png"`));
    assert.match(gallery, new RegExp(`<img loading="lazy" alt="" src="${s.base}/a/${imgArt.id}/v/1/pic\\.png"`));
    assert.doesNotMatch(gallery, new RegExp(`/a/${binArt.id}/thumb/`));

    // API includes links.thumb for versions that have a thumbnail
    const api = await (await fetch(`${s.base}/api/artifacts/${htmlArt.id}`)).json();
    assert.equal(api.versions[0].links.thumb, `${s.base}/a/${htmlArt.id}/thumb/1.png`);

    // Thumbnails count toward store.totalBytes() and are freed on delete
    const bytesWithThumb = s.app.store.totalBytes();
    await s.app.store.remove(htmlArt.id, 'deleted');
    assert.equal(s.app.store.hasThumb(htmlArt.id, 1), false);
    assert.ok(s.app.store.totalBytes() <= bytesWithThumb - FAKE_PNG.length);
    assert.equal((await fetch(`${s.base}/a/${htmlArt.id}/thumb/1.png`)).status, 410);
  } finally {
    await s.stop();
  }
});

test('thumbnails: survives restart, cleans corrupt/.tmp/symlink thumbs, and backfills missing', async () => {
  const tmp = await tempDir();
  try {
    const cfgOff = testConfig(tmp.dir, { thumbnails: 'off' });
    const app1 = await createApp(cfgOff, { log: () => {} });
    const token = app1.tokens.create('pub');
    const addr1 = await app1.listen();
    const base1 = `http://127.0.0.1:${addr1.port}`;
    const a1 = await publish({ url: base1, token, files: [file('index.html', '<h1>One</h1>')], options: { name: 'One' } });
    const a2 = await publish({ url: base1, token, files: [file('index.html', '<h1>Two</h1>')], options: { name: 'Two' } });
    const a3 = await publish({ url: base1, token, files: [file('index.html', '<h1>Three</h1>')], options: { name: 'Three' } });
    await app1.store.saveThumb(a1.id, 1, FAKE_PNG);

    // Plant a corrupt PNG + stale .tmp file in a2's thumbs dir, and a symlink in a3's thumbs dir
    const a2Thumbs = join(tmp.dir, 'artifacts', a2.id, 'thumbs');
    await mkdir(a2Thumbs, { recursive: true });
    await writeFile(join(a2Thumbs, 'v1.png'), 'not-a-png');
    await writeFile(join(a2Thumbs, 'v1.png.deadbeef.tmp'), 'stale');

    const a3Thumbs = join(tmp.dir, 'artifacts', a3.id, 'thumbs');
    await mkdir(a3Thumbs, { recursive: true });
    await symlink(app1.store.thumbPath(a1.id, 1), join(a3Thumbs, 'v1.png'));
    await app1.close();

    // Restart with thumbnails on
    const calls = [];
    const cfgOn = testConfig(tmp.dir, { thumbnails: 'on' });
    const app2 = await createApp(cfgOn, {
      log: () => {},
      captureThumbnail: async ({ meta, version }) => {
        calls.push(`${meta.id}/v${version.n}`);
        return FAKE_PNG;
      },
    });
    assert.equal(app2.store.hasThumb(a1.id, 1), true, 'valid persisted thumbnail loaded');
    assert.equal(app2.store.hasThumb(a2.id, 1), false, 'corrupt thumbnail rejected');
    assert.equal(app2.store.hasThumb(a3.id, 1), false, 'symlink thumbnail rejected');
    assert.deepEqual(await readdir(a2Thumbs), [], 'corrupt file and stale .tmp removed on init');
    assert.deepEqual(await readdir(a3Thumbs), [], 'symlink removed on init');

    await app2.listen();
    await app2.thumbnails.waitIdle();
    assert.deepEqual(calls.sort(), [`${a2.id}/v1`, `${a3.id}/v1`].sort());
    assert.equal(app2.store.hasThumb(a2.id, 1), true);
    assert.equal(app2.store.hasThumb(a3.id, 1), true);
    await app2.close();
  } finally {
    await tmp.cleanup();
  }
});

test('thumbnails: respects storage quota, deduplicates enqueue, handles delete and abort in flight', async () => {
  // 1. Storage quota: refuse saving a thumbnail that exceeds maxDataBytes
  const sQuota = await startServer(
    { thumbnails: 'on', maxDataSize: '1KB' },
    {
      captureThumbnail: async () => Buffer.concat([FAKE_PNG, Buffer.alloc(2000)]),
    },
  );
  try {
    const a = await publish({ url: sQuota.base, token: sQuota.token, files: [file('a.html', '<h1>Hi</h1>')], options: { name: 'Quota' } });
    await sQuota.app.thumbnails.waitIdle();
    assert.equal(sQuota.app.store.hasThumb(a.id, 1), false, 'oversized thumb skipped to honor maxDataSize');
  } finally {
    await sQuota.stop();
  }

  // 2. Deduplication + deletion during in-flight capture
  let releaseCapture;
  let captureCount = 0;
  const sDel = await startServer(
    { thumbnails: 'on' },
    {
      captureThumbnail: async () => {
        captureCount++;
        await new Promise((r) => { releaseCapture = r; });
        return FAKE_PNG;
      },
    },
  );
  try {
    const a = await publish({ url: sDel.base, token: sDel.token, files: [file('a.html', '<h1>Del</h1>')], options: { name: 'DeleteMe' } });
    // Duplicate enqueue while already running must be ignored
    sDel.app.thumbnails.enqueue(a.id, 1);
    sDel.app.thumbnails.enqueue(a.id, 1);
    await new Promise((r) => setTimeout(r, 20));
    await sDel.app.store.remove(a.id, 'deleted');
    releaseCapture();
    await sDel.app.thumbnails.waitIdle();
    assert.equal(captureCount, 1);
    assert.equal(sDel.app.store.hasThumb(a.id, 1), false);
  } finally {
    await sDel.stop();
  }

  // 3. Abort on app.close() while capture is in flight
  let aborted = false;
  const sAbort = await startServer(
    { thumbnails: 'on' },
    {
      captureThumbnail: async ({ signal }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        }, { once: true });
      }),
    },
  );
  await publish({ url: sAbort.base, token: sAbort.token, files: [file('a.html', '<h1>Abort</h1>')], options: { name: 'AbortMe' } });
  await new Promise((r) => setTimeout(r, 20));
  await sAbort.stop();
  assert.equal(aborted, true, 'in-flight capture receives AbortSignal on close()');
});

test('thumbnails: failed capture falls back to icon without crashing', async () => {
  const s = await startServer(
    { thumbnails: 'on' },
    {
      captureThumbnail: async () => { throw new Error('boom'); },
    },
  );
  try {
    const a = await publish({ url: s.base, token: s.token, files: [file('a.html', '<h1>Fail</h1>')], options: { name: 'Fails' } });
    await s.app.thumbnails.waitIdle();
    assert.equal(s.app.store.hasThumb(a.id, 1), false);
    const gallery = await (await fetch(`${s.base}/`)).text();
    assert.match(gallery, /class="icon"/);
    assert.doesNotMatch(gallery, new RegExp(`/a/${a.id}/thumb/`));
  } finally {
    await s.stop();
  }
});

test('thumbnails: real headless Chromium renders site assets, captures 1280x800 PNG, and blocks other loopback ports', async (t) => {
  let chromiumBin = findChromium(process.env.ARTIFACTS_CHROMIUM_PATH || '');
  if (!chromiumBin) {
    try {
      const { chromium } = await import('playwright');
      const p = chromium.executablePath();
      if (p && existsSync(p)) chromiumBin = p;
    } catch { /* playwright not installed */ }
  }
  if (!chromiumBin) {
    t.skip('no Chromium binary available in this environment');
    return;
  }

  let leaked = false;
  const secretSrv = createServer((req, res) => { leaked = true; res.end('secret'); });
  await new Promise((r) => secretSrv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => secretSrv.close(r)));
  const secretPort = secretSrv.address().port;

  const s = await startServer({ thumbnails: 'on', chromiumPath: chromiumBin, thumbnailTimeout: '30s' });
  t.after(() => s.stop());

  const html = `<!doctype html><html><head><link rel="stylesheet" href="./assets/style.css"></head><body>
    <h1>Real Thumbnail</h1>
    <p>Rendered from nested site assets</p>
    <script>fetch("http://127.0.0.1:${secretPort}/leak").catch(()=>{});</script>
    <img src="http://127.0.0.1:${secretPort}/img.png">
  </body></html>`;
  const css = 'body{margin:0;background:linear-gradient(135deg,#0f172a,#1d4ed8);color:#f8fafc;font:48px sans-serif;padding:64px}';
  const r = await publish({
    url: s.base, token: s.token,
    files: [file('index.html', html), file('assets/style.css', css)],
    options: { name: 'Chromium E2E' },
  });
  await s.app.thumbnails.waitIdle();

  assert.equal(s.app.store.hasThumb(r.id, 1), true, 'thumbnail was generated');
  assert.equal(leaked, false, 'artifact JS/HTML must not reach other loopback ports during capture');

  const res = await fetch(`${s.base}/a/${r.id}/thumb/1.png`);
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.subarray(1, 4).toString(), 'PNG');
  assert.equal(buf.readUInt32BE(16), 1280);
  assert.equal(buf.readUInt32BE(20), 800);
  assert.ok(buf.length > 10000, `expected rich rendered PNG, got ${buf.length} bytes`);
});

test('thumbnails: real pdftoppm renders page 1 of a PDF to a bounded PNG without Chromium', async (t) => {
  const pdftoppm = findPdftoppm();
  if (!pdftoppm) {
    t.skip('pdftoppm not available in this environment');
    return;
  }

  const s = await startServer({ thumbnails: 'on', chromiumPath: '/nonexistent-chromium' });
  t.after(() => s.stop());

  const r = await publish({
    url: s.base, token: s.token,
    files: [file('report.pdf', minimalPdf())],
    options: { name: 'PDF E2E' },
  });
  await s.app.thumbnails.waitIdle();

  assert.equal(s.app.store.hasThumb(r.id, 1), true, 'PDF thumbnail was generated');
  const res = await fetch(`${s.base}/a/${r.id}/thumb/1.png`);
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.subarray(1, 4).toString(), 'PNG');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  assert.ok(width > 0 && width <= 1280, `width bounded to <=1280, got ${width}`);
  assert.ok(height > 0 && height <= 1280, `height bounded to <=1280, got ${height}`);
});
