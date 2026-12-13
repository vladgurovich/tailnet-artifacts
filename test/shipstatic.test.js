import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { shareToShipStatic, safeChildEnv, SHIPSTATIC_TTL_MS } from '../src/shipstatic.js';
import { Store } from '../src/store.js';
import { TokenStore } from '../src/tokens.js';
import { createApp } from '../src/server.js';
import { publish, shareArtifact } from '../src/cli/client.js';
import { detectKind } from '../src/store.js';
import { tempDir, testConfig, Clock, OWNER, STRANGER, file } from './helpers.js';

test('shareToShipStatic stages files under /s/<token>/ with blank root, trailing slash, and 72h expiry', async () => {
  const versionDir = await mkdtemp(join(tmpdir(), 'ta-ship-test-'));
  try {
    await writeFile(join(versionDir, 'mockup.html'), '<h1>Hello</h1>');
    await mkdir(join(versionDir, 'assets'), { recursive: true });
    await writeFile(join(versionDir, 'assets', 'app.css'), 'body{}');
    await symlink('/etc/passwd', join(versionDir, 'link.txt'));

    let capturedRootHtml = '';
    let capturedStagedHtml = '';
    let hasAsset = false;
    let hasSymlink = true;
    let stagedPath = '';

    const fixedNow = 1_700_000_000_000;
    const result = await shareToShipStatic({
      versionDir,
      version: 2,
      kind: 'html',
      entry: 'mockup.html',
      now: () => fixedNow,
      async runShip(stage) {
        stagedPath = stage;
        capturedRootHtml = await readFile(join(stage, 'index.html'), 'utf8');
        const entries = await readdir(join(stage, 's'));
        assert.equal(entries.length, 1);
        assert.match(entries[0], /^[A-Za-z0-9_-]{32}$/);
        const dropDir = join(stage, 's', entries[0]);
        capturedStagedHtml = await readFile(join(dropDir, 'index.html'), 'utf8');
        hasAsset = await stat(join(dropDir, 'assets', 'app.css')).then(() => true, () => false);
        hasSymlink = await stat(join(dropDir, 'link.txt')).then(() => true, () => false);
        return {
          deployment: 'demo-drop-abc1234.shipstatic.com',
          expires: Math.floor((fixedNow + SHIPSTATIC_TTL_MS) / 1000),
        };
      },
    });

    assert.match(capturedRootHtml, /Not found/);
    assert.match(capturedRootHtml, /noindex,nofollow/);
    assert.equal(capturedStagedHtml, '<h1>Hello</h1>');
    assert.equal(hasAsset, true);
    assert.equal(hasSymlink, false);
    assert.match(result.url, /^https:\/\/demo-drop-abc1234\.shipstatic\.com\/s\/[A-Za-z0-9_-]{32}\/$/);
    assert.equal(result.version, 2);
    assert.equal(result.createdAt, fixedNow);
    assert.equal(result.expiresAt, fixedNow + SHIPSTATIC_TTL_MS);

    await assert.rejects(() => stat(stagedPath));
  } finally {
    await rm(versionDir, { recursive: true, force: true });
  }
});

test('shareToShipStatic handles wrapperHtml, pdf/subfolder entries, and invalid URLs', async () => {
  const versionDir = await mkdtemp(join(tmpdir(), 'ta-ship-md-'));
  try {
    await writeFile(join(versionDir, 'report.pdf'), '%PDF-1.4');
    const pdfRes = await shareToShipStatic({
      versionDir,
      version: 1,
      kind: 'pdf',
      entry: 'report.pdf',
      async runShip() { return { url: 'http://pdf-drop.shipstatic.com' }; },
    });
    assert.match(pdfRes.url, /^https:\/\/pdf-drop\.shipstatic\.com\/s\/[A-Za-z0-9_-]{32}\/report\.pdf$/);

    let stagedIndex = '';
    const mdRes = await shareToShipStatic({
      versionDir,
      version: 1,
      kind: 'markdown',
      entry: 'notes.md',
      wrapperHtml: '<main><h1>Notes</h1></main>',
      async runShip(stage) {
        const [tok] = await readdir(join(stage, 's'));
        stagedIndex = await readFile(join(stage, 's', tok, 'index.html'), 'utf8');
        return { url: 'https://md-drop.shipstatic.com' };
      },
    });
    assert.equal(stagedIndex, '<main><h1>Notes</h1></main>');
    assert.match(mdRes.url, /^https:\/\/md-drop\.shipstatic\.com\/s\/[A-Za-z0-9_-]{32}\/$/);

    await assert.rejects(
      () => shareToShipStatic({ versionDir, version: 1, kind: 'html', entry: 'index.html', async runShip() { return {}; } }),
      /did not return a URL/i,
    );
    await assert.rejects(
      () => shareToShipStatic({ versionDir, version: 1, kind: 'html', entry: 'index.html', async runShip() { return { url: 'not a url' }; } }),
      /invalid URL/i,
    );
    await assert.rejects(
      () => shareToShipStatic({ versionDir, version: 1, kind: 'html', entry: 'index.html', async runShip() { return { url: 'javascript:alert(1)' }; } }),
      /non-HTTPS/i,
    );
  } finally {
    await rm(versionDir, { recursive: true, force: true });
  }
});

test('Store.recordShare persists active shares and prunes expired ones', async () => {
  const tmp = await tempDir();
  let now = 1_700_000_000_000;
  try {
    const store = new Store(testConfig(tmp.dir), { now: () => now });
    await store.init();
    const { meta } = await store.publish([file('index.html', '<p>hi</p>')], { name: 'Demo' });

    await store.recordShare(meta.id, {
      version: 1,
      url: 'https://a.shipstatic.com/s/tok1/',
      deployment: 'a.shipstatic.com',
      createdAt: now,
      expiresAt: now + 1000,
    });
    assert.equal(store.lookup(meta.id).meta.shares.length, 1);

    now += 2000;
    const updated = await store.recordShare(meta.id, {
      version: 1,
      url: 'https://b.shipstatic.com/s/tok2/',
      deployment: 'b.shipstatic.com',
      createdAt: now,
      expiresAt: now + SHIPSTATIC_TTL_MS,
    });
    assert.equal(updated.shares.length, 1);
    assert.equal(updated.shares[0].url, 'https://b.shipstatic.com/s/tok2/');
  } finally {
    await tmp.cleanup();
  }
});

test('POST /api/artifacts/:id/share auth, reuse, coalescing, force, errors, and UI rendering', async () => {
  const tmp = await tempDir();
  const clock = new Clock(Date.UTC(2026, 5, 1));
  let shipCalls = 0;
  let failNext = false;
  let delayMs = 0;

  const app = await createApp(testConfig(tmp.dir), {
    log: () => {},
    now: clock.now,
    async shipShare({ version, wrapperHtml, now }) {
      shipCalls++;
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (failNext) throw new Error('shipstatic unreachable');
      const createdAt = now();
      return {
        url: `https://drop-${shipCalls}.shipstatic.com/s/tok${shipCalls}/`,
        deployment: `drop-${shipCalls}.shipstatic.com`,
        version,
        createdAt,
        expiresAt: createdAt + SHIPSTATIC_TTL_MS,
        hadWrapper: wrapperHtml != null,
      };
    },
  });
  const token = app.tokens.create('agent-a');
  const otherToken = app.tokens.create('agent-b');
  const addr = await app.listen();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const pub = await publish({ url: base, token, files: [file('notes.md', '# Hi\n\n<script>alert(1)</script>')], options: { name: 'Notes' } });
    const shareEndpoint = `${base}/api/artifacts/${pub.id}/share`;

    // Auth & CSRF checks
    assert.equal((await fetch(shareEndpoint, { method: 'POST' })).status, 401);
    assert.equal((await fetch(shareEndpoint, { method: 'POST', headers: { ...STRANGER, 'x-artifacts-csrf': '1' } })).status, 403);
    assert.equal((await fetch(shareEndpoint, { method: 'POST', headers: OWNER })).status, 403);
    assert.equal((await fetch(shareEndpoint, { method: 'POST', headers: { Authorization: `Bearer ${otherToken}` } })).status, 403);

    // Validation & missing/non-existent version
    const badVer = await fetch(shareEndpoint, {
      method: 'POST',
      headers: { ...OWNER, 'x-artifacts-csrf': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ version: 'abc' }),
    });
    assert.equal(badVer.status, 400);
    assert.equal((await badVer.json()).error, 'bad_version');

    const missingVer = await fetch(shareEndpoint, {
      method: 'POST',
      headers: { ...OWNER, 'x-artifacts-csrf': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ version: 99 }),
    });
    assert.equal(missingVer.status, 404);

    assert.equal((await fetch(`${base}/api/artifacts/no-such-aaaa/share`, {
      method: 'POST',
      headers: { ...OWNER, 'x-artifacts-csrf': '1' },
    })).status, 404);

    // Concurrent calls coalesce into a single ShipStatic upload
    delayMs = 40;
    const [r1, r2] = await Promise.all([
      fetch(shareEndpoint, { method: 'POST', headers: { ...OWNER, 'x-artifacts-csrf': '1' } }),
      fetch(shareEndpoint, { method: 'POST', headers: { ...OWNER, 'x-artifacts-csrf': '1' } }),
    ]);
    delayMs = 0;
    const [b1, b2] = await Promise.all([r1.json(), r2.json()]);
    assert.equal(shipCalls, 1);
    assert.equal(b1.share.url, 'https://drop-1.shipstatic.com/s/tok1/');
    assert.equal(b2.share.url, 'https://drop-1.shipstatic.com/s/tok1/');
    assert.deepEqual([r1.status, r2.status].sort(), [200, 201]);

    // Subsequent call reuses existing active share (200)
    const r3 = await fetch(shareEndpoint, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r3.status, 200);
    assert.equal((await r3.json()).reused, true);
    assert.equal(shipCalls, 1);

    // GET /api/artifacts/:id hides active shares from unauthenticated viewers, but returns them to owners/creators
    const anonMeta = await (await fetch(`${base}/api/artifacts/${pub.id}`)).json();
    assert.deepEqual(anonMeta.shares, []);
    const ownerMeta = await (await fetch(`${base}/api/artifacts/${pub.id}`, { headers: OWNER })).json();
    assert.equal(ownerMeta.shares.length, 1);
    assert.equal(ownerMeta.shares[0].url, 'https://drop-1.shipstatic.com/s/tok1/');
    const creatorMeta = await (await fetch(`${base}/api/artifacts/${pub.id}`, { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.equal(creatorMeta.shares.length, 1);

    // Owner pages render unified share dialog + active public link attribute
    const galleryHtml = await (await fetch(`${base}/`, { headers: OWNER })).text();
    assert.match(galleryHtml, /id="share-dialog"/);
    assert.match(galleryHtml, /data-public-share-url="https:\/\/drop-1\.shipstatic\.com\/s\/tok1\/"/);

    // force: true creates a new share (201)
    const r4 = await fetch(shareEndpoint, {
      method: 'POST',
      headers: { ...OWNER, 'x-artifacts-csrf': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(r4.status, 201);
    assert.equal(shipCalls, 2);
    assert.equal((await r4.json()).share.url, 'https://drop-2.shipstatic.com/s/tok2/');

    // Upstream ShipStatic failure returns 502 share_failed
    failNext = true;
    const r5 = await fetch(shareEndpoint, {
      method: 'POST',
      headers: { ...OWNER, 'x-artifacts-csrf': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    failNext = false;
    assert.equal(r5.status, 502);
    assert.equal((await r5.json()).error, 'share_failed');

    // Expired artifact returns 410 gone
    clock.advance(8 * 86400e3);
    const rGone = await fetch(shareEndpoint, { method: 'POST', headers: { ...OWNER, 'x-artifacts-csrf': '1' } });
    assert.equal(rGone.status, 410);
  } finally {
    await app.close();
    await tmp.cleanup();
  }
});

test('shareArtifact client helper and .env.example text detection', async () => {
  assert.deepEqual(detectKind([file('.env.example', 'FOO=bar')]), { kind: 'text', entry: '.env.example' });
  assert.deepEqual(detectKind([file('app.env.example', 'FOO=bar')]), { kind: 'text', entry: 'app.env.example' });

  const tmp = await tempDir();
  const clock = new Clock(Date.UTC(2026, 5, 1));
  const app = await createApp(testConfig(tmp.dir), {
    log: () => {},
    now: clock.now,
    async shipShare({ version, now }) {
      return {
        url: 'https://cli-drop.shipstatic.com/s/tokcli/',
        deployment: 'cli-drop.shipstatic.com',
        version,
        createdAt: now(),
        expiresAt: now() + SHIPSTATIC_TTL_MS,
      };
    },
  });
  const token = app.tokens.create('cli-agent');
  const addr = await app.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const pub = await publish({ url: base, token, files: [file('index.html', '<h1>hi</h1>')], options: { name: 'CLI Share' } });
    const res = await shareArtifact({ url: base, token, id: pub.id });
    assert.equal(res.share.url, 'https://cli-drop.shipstatic.com/s/tokcli/');
    assert.equal(res.reused, false);
    const res2 = await shareArtifact({ url: base, token, id: pub.id, version: 1 });
    assert.equal(res2.reused, true);
    const res3 = await shareArtifact({ url: base, token, id: pub.id, force: true });
    assert.equal(res3.reused, false);

    // Client error handling: missing url/token, 404, timeout -> exitCode 7
    await assert.rejects(() => shareArtifact({ url: '', token, id: pub.id }), (e) => e.exitCode === 2);
    await assert.rejects(() => shareArtifact({ url: base, token: '', id: pub.id }), (e) => e.exitCode === 2);
    await assert.rejects(() => shareArtifact({ url: base, token, id: 'no-such-aaaa' }), (e) => e.exitCode === 5);
    await assert.rejects(
      () => publish({
        url: base, token, files: [file('a.html', 'x')], options: {}, timeoutMs: 20,
        fetchImpl: (_u, { signal }) => new Promise((_res, rej) => {
          signal.addEventListener('abort', () => rej(signal.reason));
        }),
      }),
      (e) => e.code === 'network' && e.exitCode === 7 && /timed out/i.test(e.message),
    );
  } finally {
    await app.close();
    await tmp.cleanup();
  }
});

test('artifacts share CLI argument validation, safeChildEnv, linear path conflicts, and atomic token writes', async () => {
  // safeChildEnv isolates secrets and sets HOME/cache to the private dir
  const env = safeChildEnv('/tmp/private-cache-xyz');
  assert.equal(env.HOME, '/tmp/private-cache-xyz');
  assert.equal(env.XDG_CACHE_HOME, '/tmp/private-cache-xyz');
  assert.equal(env.ARTIFACTS_TOKEN, undefined);

  // CLI validation: missing id and invalid --version exit with code 2
  const runCli = (args) => new Promise((resolve) => {
    execFile(process.execPath, ['bin/tailnet-artifacts.js', ...args], (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
  assert.equal((await runCli(['share'])).code, 2);
  assert.equal((await runCli(['share', 'abc-1234', '--version', '0'])).code, 2);
  assert.equal((await runCli(['share', 'abc-1234', '--version', '999999999'])).code, 2);

  // Linear path-conflict check: reverse order, deeply nested, and mixed-case
  const tmp = await tempDir();
  try {
    const store = new Store(testConfig(tmp.dir));
    await store.init();
    await assert.rejects(() => store.publish([file('a/b.html', '1'), file('a', '2')]), (e) => e.code === 'path_conflict');
    await assert.rejects(() => store.publish([file('a/b/c.html', '1'), file('a/b', '2')]), (e) => e.code === 'path_conflict');
    await assert.rejects(() => store.publish([file('A/b.html', '1'), file('a', '2')]), (e) => e.code === 'path_conflict');
    await assert.rejects(() => store.publish([file('A', '1'), file('a/b.html', '2')]), (e) => e.code === 'path_conflict');

    // Atomic token writes leave no .tmp files and preserve 0o600
    const tokenFile = join(tmp.dir, 'tokens');
    const ts = new TokenStore(tokenFile);
    ts.create('alpha');
    ts.revoke('alpha');
    const entries = await readdir(tmp.dir);
    assert.equal(entries.some((f) => f.endsWith('.tmp')), false);
    assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
  } finally {
    await tmp.cleanup();
  }
});
