import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { symlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir, startServer, OWNER, file } from './helpers.js';
import { clientConfig, validateServerUrl, redactUrl, screenshot, publish } from '../src/cli/client.js';
import { saveLogin } from '../src/cli/setup.js';

const BIN = fileURLToPath(new URL('../bin/tailnet-artifacts.js', import.meta.url));
const COMPOSE = fileURLToPath(new URL('../deploy/docker/compose.yaml', import.meta.url));

test('H2: Docker Compose forwards ARTIFACTS_THUMBNAILS to the artifacts container', () => {
  const yaml = readFileSync(COMPOSE, 'utf8');
  assert.match(yaml, /ARTIFACTS_THUMBNAILS:\s*\$\{ARTIFACTS_THUMBNAILS:-auto\}/);
});

test('H3: validateServerUrl requires HTTPS outside loopback and rejects embedded credentials', () => {
  assert.equal(validateServerUrl('https://artifacts.tail123.ts.net/'), 'https://artifacts.tail123.ts.net');
  assert.equal(validateServerUrl('http://127.0.0.1:8790/'), 'http://127.0.0.1:8790');
  assert.equal(validateServerUrl('http://localhost:8790'), 'http://localhost:8790');
  assert.throws(() => validateServerUrl('http://artifacts.tail123.ts.net'), /refusing plain http:\/\//);
  assert.throws(() => validateServerUrl('https://user:pass@artifacts.tail123.ts.net'), /embedded credentials/);
  assert.throws(() => validateServerUrl('file:///etc/passwd'), /must be http/);
});

test('H3: clientConfig does not send saved token when ARTIFACTS_URL points to a different origin', async () => {
  const tmp = await tempDir();
  try {
    const env = { XDG_CONFIG_HOME: tmp.dir };
    saveLogin({ url: 'https://good.tail123.ts.net', token: 'ta_secret_token_value_1234567890' }, env);

    // Same origin reuses saved token
    const same = clientConfig({ ...env, ARTIFACTS_URL: 'https://good.tail123.ts.net/' });
    assert.equal(same.token, 'ta_secret_token_value_1234567890');

    // Different origin drops saved token unless ARTIFACTS_TOKEN is explicitly provided
    const other = clientConfig({ ...env, ARTIFACTS_URL: 'https://evil.example.com' });
    assert.equal(other.url, 'https://evil.example.com');
    assert.equal(other.token, undefined);

    // Explicit ARTIFACTS_TOKEN still works with overridden URL
    const explicit = clientConfig({ ...env, ARTIFACTS_URL: 'https://other.tail123.ts.net', ARTIFACTS_TOKEN: 'ta_override_token_1234567890' });
    assert.equal(explicit.token, 'ta_override_token_1234567890');

    // Interrupted login: credentials.json updated to new origin while config.json still points to old origin -> refuses mismatch
    await writeFile(join(tmp.dir, 'tailnet-artifacts', 'config.json'), JSON.stringify({ url: 'https://old.tail123.ts.net' }));
    const mismatch = clientConfig(env);
    assert.equal(mismatch.url, 'https://old.tail123.ts.net');
    assert.equal(mismatch.token, undefined);
  } finally {
    await tmp.cleanup();
  }
});

test('M1 & M2: redactUrl strips credentials, query and fragment; screenshot rejects non-http(s) schemes', async () => {
  assert.equal(
    redactUrl('https://user:secret@app.example.com/report?token=abc&x=1#section'),
    'https://app.example.com/report',
  );
  await assert.rejects(
    () => screenshot('file:///etc/passwd'),
    /screenshot URL must be http\(s\)/,
  );
});

test('M7: serve refuses non-loopback bind when identity=tailscale unless explicitly overridden', async () => {
  const tmp = await tempDir();
  try {
    const res = await new Promise((resolve) => {
      execFile(process.execPath, [BIN, 'serve'], {
        env: {
          PATH: process.env.PATH,
          ARTIFACTS_DATA_DIR: tmp.dir,
          ARTIFACTS_HOST: '0.0.0.0',
          ARTIFACTS_PORT: '0',
          ARTIFACTS_PUBLIC_URL: 'https://artifacts.example.ts.net',
          ARTIFACTS_IDENTITY: 'tailscale',
          ARTIFACTS_THUMBNAILS: 'off',
        },
        timeout: 5000,
      }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
    });
    assert.notEqual(res.code, 0);
    assert.equal(res.stdout.includes('"listening"'), false, 'must fail before starting server');
    assert.match(JSON.parse(res.stderr).message, /refusing to bind 0\.0\.0\.0 with identity="tailscale"/);
  } finally {
    await tmp.cleanup();
  }
});

test('L3: saveLogin refuses to write through a symlinked config directory', async () => {
  const tmp = await tempDir();
  try {
    const realTarget = join(tmp.dir, 'real');
    const linkDir = join(tmp.dir, 'tailnet-artifacts');
    await symlink(realTarget, linkDir);
    assert.throws(
      () => saveLogin({ url: 'https://artifacts.example.ts.net', token: 'ta_1234567890123456789012' }, { XDG_CONFIG_HOME: tmp.dir }),
      /symlinked directory/,
    );
  } finally {
    await tmp.cleanup();
  }
});

test('M6: GET /api/artifacts hides shares from unrelated publish tokens but shows them to creator, admin, and owner', async () => {
  const s = await startServer({}, {
    shipShare: async () => ({
      version: 1,
      url: 'https://drop.shipstatic.com/s/secret123/',
      deployment: 'dep1',
      createdAt: Date.now(),
      expiresAt: Date.now() + 72 * 3600e3,
    }),
  });
  try {
    const otherTok = s.app.tokens.create('other-pub', 'publish');
    const adminTok = s.app.tokens.create('ops', 'admin');
    const a = await publish({ url: s.base, token: s.token, files: [file('index.html', '<h1>Hi</h1>')], options: { name: 'Shared' } });
    const sh = await fetch(`${s.base}/api/artifacts/${a.id}/share`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.token}` },
    });
    assert.equal(sh.status, 201);

    const listAs = async (headers = {}) => (await (await fetch(`${s.base}/api/artifacts`, { headers })).json()).artifacts[0].shares;
    assert.deepEqual(await listAs(), [], 'anonymous viewer sees no shares');
    assert.deepEqual(await listAs({ Authorization: `Bearer ${otherTok}` }), [], 'unrelated publish token sees no shares');
    assert.equal((await listAs({ Authorization: `Bearer ${s.token}` })).length, 1, 'creator token sees shares');
    assert.equal((await listAs({ Authorization: `Bearer ${adminTok}` })).length, 1, 'admin token sees shares');
    assert.equal((await listAs(OWNER)).length, 1, 'owner sees shares');
  } finally {
    await s.stop();
  }
});
