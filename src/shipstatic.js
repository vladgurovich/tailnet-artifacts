// Anonymous 72-hour public sharing via ShipStatic (`npx -y @shipstatic/ship`).
//
// Stages a single artifact version under /s/<192-bit-token>/ with a blank root
// index.html and 404.html so Certificate Transparency scrapers hitting the
// random *.shipstatic.com subdomain only see "Not found".
import { randomBytes } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SHIPSTATIC_TTL_MS = 72 * 60 * 60 * 1000;
export const SHIPSTATIC_PKG = '@shipstatic/ship@3.14.1';
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

const BLANK_HTML = '<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Not found</title><p>Not found.</p>\n';

/**
 * Publish one artifact version anonymously to ShipStatic.
 * Returns { url, deployment, version, createdAt, expiresAt }.
 */
export async function shareToShipStatic({
  versionDir,
  version,
  kind,
  entry,
  wrapperHtml = null,
  now = () => Date.now(),
  runShip = defaultRunShip,
}) {
  const token = randomBytes(24).toString('base64url'); // 192 bits of entropy
  const stage = await mkdtemp(join(tmpdir(), 'ta-ship-'));
  try {
    await writeFile(join(stage, 'index.html'), BLANK_HTML);
    await writeFile(join(stage, '404.html'), BLANK_HTML);

    const dropDir = join(stage, 's', token);
    await mkdir(dropDir, { recursive: true });
    await copyTreeNoSymlinks(versionDir, dropDir);

    let entryRel = '';
    if (wrapperHtml != null) {
      await writeFile(join(dropDir, 'index.html'), wrapperHtml);
    } else if (kind === 'html' && entry !== 'index.html') {
      await cp(join(dropDir, entry), join(dropDir, 'index.html'));
    } else if (kind === 'pdf' || (kind === 'site' && entry !== 'index.html')) {
      entryRel = entry;
    }

    const deployed = await runShip(stage);
    const rawUrl = deployed?.url || (deployed?.deployment ? `https://${deployed.deployment}` : '');
    const baseUrl = normalizeHttpsOrigin(rawUrl);

    const createdAt = now();
    const expiresAt = typeof deployed.expires === 'number' && Number.isFinite(deployed.expires)
      ? deployed.expires * 1000
      : createdAt + SHIPSTATIC_TTL_MS;

    const encodedEntry = entryRel ? entryRel.split('/').map(encodeURIComponent).join('/') : '';
    return {
      url: `${baseUrl}/s/${token}/${encodedEntry}`,
      deployment: deployed.deployment ?? null,
      version,
      createdAt,
      expiresAt,
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function normalizeHttpsOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('ShipStatic did not return a URL');
  }
  let u;
  try {
    u = new URL(rawUrl.trim().replace(/^http:\/\//i, 'https://'));
  } catch {
    throw new Error(`ShipStatic returned an invalid URL: ${rawUrl}`);
  }
  if (u.protocol !== 'https:' || !u.hostname) {
    throw new Error(`ShipStatic returned a non-HTTPS URL: ${rawUrl}`);
  }
  return u.origin;
}

async function copyTreeNoSymlinks(srcDir, destDir) {
  for (const e of await readdir(srcDir, { withFileTypes: true })) {
    const src = join(srcDir, e.name);
    const dest = join(destDir, e.name);
    const st = await lstat(src);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      await mkdir(dest, { recursive: true });
      await copyTreeNoSymlinks(src, dest);
    } else if (st.isFile()) {
      await cp(src, dest);
    }
  }
}

let processCacheDirPromise = null;
function getPrivateCacheDir() {
  if (!processCacheDirPromise) {
    processCacheDirPromise = mkdtemp(join(tmpdir(), 'ta-shipstatic-cache-')).catch((err) => {
      processCacheDirPromise = null;
      throw err;
    });
  }
  return processCacheDirPromise;
}

export function safeChildEnv(cacheDir) {
  const out = {};
  for (const k of ['PATH', 'TMPDIR', 'TEMP', 'TMP']) {
    if (process.env[k]) out[k] = process.env[k];
  }
  // Always give npx a private, writable HOME and npm cache inside tmpdir() so it
  // works under systemd ProtectHome=true without shared /tmp symlink risks.
  out.HOME = cacheDir;
  out.XDG_CACHE_HOME = cacheDir;
  out.npm_config_cache = process.env.npm_config_cache || join(cacheDir, 'npm');
  return out;
}

function killGroup(p, sig) {
  if (!p.pid) return;
  try {
    if (process.platform !== 'win32') process.kill(-p.pid, sig);
    else p.kill(sig);
  } catch { /* already exited */ }
}

async function defaultRunShip(dir, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const pkg = process.env.ARTIFACTS_SHIPSTATIC_PKG || SHIPSTATIC_PKG;
  const cacheDir = await getPrivateCacheDir();
  return new Promise((resolve, reject) => {
    const p = spawn('npx', ['-y', pkg, dir, '--no-path-detect', '--no-spa-detect', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: safeChildEnv(cacheDir),
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(p, 'SIGTERM');
      killTimer = setTimeout(() => killGroup(p, 'SIGKILL'), 3000);
      killTimer.unref();
      finish(reject, new Error(`ShipStatic upload timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    timer.unref();

    p.stdout.on('data', (d) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += d.toString('utf8').slice(0, MAX_OUTPUT_BYTES - stdout.length);
    });
    p.stderr.on('data', (d) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += d.toString('utf8').slice(0, MAX_OUTPUT_BYTES - stderr.length);
    });
    p.on('error', (e) => {
      if (!timedOut) clearTimeout(killTimer);
      finish(reject, new Error(`could not run npx ${pkg}: ${e.message}`));
    });
    p.on('close', (code) => {
      // Keep killTimer armed after a timeout so surviving descendants in the process group still get SIGKILL.
      if (!timedOut) clearTimeout(killTimer);
      if (code !== 0) {
        return finish(reject, new Error(`ShipStatic upload failed (exit ${code}): ${(stderr || stdout).trim().slice(-500)}`));
      }
      const start = stdout.indexOf('{');
      const end = stdout.lastIndexOf('}');
      if (start === -1 || end === -1) {
        return finish(reject, new Error(`could not parse JSON from ShipStatic output: ${stdout.slice(-300)}`));
      }
      try {
        finish(resolve, JSON.parse(stdout.slice(start, end + 1)));
      } catch (e) {
        finish(reject, new Error(`invalid JSON from ShipStatic: ${e.message}`));
      }
    });
  });
}
