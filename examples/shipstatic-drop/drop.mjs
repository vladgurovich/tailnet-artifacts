#!/usr/bin/env node
// Zero-config anonymous drop via ShipStatic (`npx -y @shipstatic/ship`).
//
// Stages the file or directory under /s/<192-bit-token>/ with a blank root
// index.html so Certificate Transparency scrapers hitting the subdomain only
// see "Not found".
//
// Usage:
//   node examples/shipstatic-drop/drop.mjs <file|dir>

import { randomBytes } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';

const ALWAYS_SKIP = new Set(['.git', '.hg', '.svn', '.DS_Store', 'Thumbs.db', 'node_modules']);

const target = process.argv[2];
if (!target || target === '--help' || target === '-h') {
  console.error('Usage: node examples/shipstatic-drop/drop.mjs <file|dir>');
  process.exit(target ? 0 : 2);
}

const files = await collect(target);
const token = randomBytes(24).toString('base64url'); // 192 bits of entropy
const isSingleHtml = files.length === 1 && /\.html?$/i.test(files[0].rel);
const entryRel = isSingleHtml ? '' : (files.length === 1 ? files[0].rel : '');

const stage = await mkdtemp(join(tmpdir(), 'shipstatic-drop-'));
try {
  const blank = '<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><title>Not found</title><p>Not found.</p>\n';
  await writeFile(join(stage, 'index.html'), blank);
  await writeFile(join(stage, '404.html'), blank);

  const dropDir = join(stage, 's', token);
  await mkdir(dropDir, { recursive: true });
  for (const f of files) {
    const destRel = isSingleHtml ? 'index.html' : f.rel;
    const dest = join(dropDir, destRel);
    await mkdir(join(dest, '..'), { recursive: true });
    await cp(f.full, dest);
  }

  const deployed = await runShip(stage);
  const rawUrl = deployed.url || (deployed.deployment ? `https://${deployed.deployment}` : '');
  const baseUrl = rawUrl.replace(/^http:\/\//, 'https://').replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error(`ship did not return a URL: ${JSON.stringify(deployed)}`);
  }

  const encodedEntry = entryRel ? entryRel.split('/').map(encodeURIComponent).join('/') : '';
  const shareUrl = `${baseUrl}/s/${token}/${encodedEntry}`;

  console.log(JSON.stringify({
    url: shareUrl,
    rootUrl: `${baseUrl}/`,
    token,
    files: files.length,
    deployment: deployed.deployment ?? null,
    expires: deployed.expires ?? null,
  }, null, 2));
} finally {
  await rm(stage, { recursive: true, force: true });
}

async function collect(path) {
  const st = await lstat(path);
  if (st.isFile()) return [{ rel: basename(path), full: path }];
  if (!st.isDirectory()) throw new Error(`${path} is not a file or directory`);
  const out = [];
  async function walk(dir) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (ALWAYS_SKIP.has(e.name) || e.name.startsWith('.') || e.isSymbolicLink()) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) out.push({ rel: relative(path, full).split(sep).join('/'), full });
    }
  }
  await walk(path);
  if (!out.length) throw new Error(`${path} has no publishable files`);
  return out;
}

function runShip(dir) {
  return new Promise((resolve, reject) => {
    const p = spawn('npx', ['-y', '@shipstatic/ship', dir, '--no-path-detect', '--no-spa-detect', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`ship failed (exit ${code}): ${(stderr || stdout).trim().slice(-600)}`));
      }
      const start = stdout.indexOf('{');
      const end = stdout.lastIndexOf('}');
      if (start === -1 || end === -1) {
        return reject(new Error(`could not parse JSON from ship output: ${stdout.slice(-400)}`));
      }
      try {
        resolve(JSON.parse(stdout.slice(start, end + 1)));
      } catch (e) {
        reject(new Error(`invalid JSON from ship: ${e.message}`));
      }
    });
  });
}
