// Persistent JSON cache of external URL check results, so repeat runs can skip
// re-fetching URLs verified recently. Zero dependencies: Node's standard library only.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const CACHE_VERSION = 1;
export const DEFAULT_CACHE_TTL_SECONDS = 86_400;

/**
 * Load a cache file into a `Map` of key -> `{ status, httpStatus, reason,
 * finalUrl?, redirects?, checkedAt }`. A missing, unreadable, corrupt, or
 * wrong-version file yields an empty Map (never throws). Entries older than
 * `ttlSeconds` (default 86400) relative to `now` (epoch ms, default
 * `Date.now()`) are dropped.
 */
export async function loadCache(file, { now = Date.now(), ttlSeconds = DEFAULT_CACHE_TTL_SECONDS } = {}) {
  const cache = new Map();
  let parsed;
  try {
    parsed = JSON.parse((await readFile(file, 'utf8')).replace(/^﻿/, ''));
  } catch {
    return cache;
  }
  if (!isObject(parsed) || parsed.version !== CACHE_VERSION || !isObject(parsed.entries)) return cache;
  const nowMs = typeof now === 'function' ? now() : now;
  const maxAge = Number(ttlSeconds) * 1000;
  for (const [key, entry] of Object.entries(parsed.entries)) {
    if (!isValidEntry(entry)) continue;
    if (nowMs - entry.checkedAt > maxAge) continue;
    cache.set(key, { ...entry });
  }
  return cache;
}

/**
 * Atomically write `cache` (a Map or plain object of key -> entry) to `file`:
 * the JSON is written to a temp file in the same directory, then renamed over
 * the target. The parent directory is created if needed.
 */
export async function saveCache(file, cache) {
  const entries = {};
  const pairs = cache instanceof Map ? cache.entries() : Object.entries(cache ?? {});
  for (const [key, entry] of pairs) {
    if (isValidEntry(entry)) entries[key] = entry;
  }
  const dir = path.dirname(path.resolve(file));
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify({ version: CACHE_VERSION, entries }, null, 2)}\n`);
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function isValidEntry(entry) {
  return isObject(entry)
    && (entry.status === 'ok' || entry.status === 'warning')
    && Number.isFinite(entry.checkedAt);
}
