// External link checker: verifies http(s) URLs with Node's built-in `fetch`.
// Identical URLs are fetched once; requests run with bounded concurrency, a
// per-request timeout, HEAD→GET fallback, and retries on transient failures.

import { setTimeout as sleep } from 'node:timers/promises';

const DEFAULTS = { concurrency: 5, timeoutMs: 10_000, retries: 2, retryDelayMs: 500 };
const HEAD_UNSUPPORTED = new Set([405, 501]);

/**
 * Check every http/https reference in `refs` (`{ file, line, target }`); other
 * schemes and relative links are ignored.
 * Options: `concurrency` (default 5), `timeoutMs` (per request, default 10000),
 * `retries` (extra attempts on 429/5xx/network errors, default 2),
 * `retryDelayMs` (base for exponential backoff, default 500),
 * `ignorePatterns` (strings matched as substrings, or RegExps), `headers`,
 * and `fetchImpl` (defaults to global `fetch`).
 * Returns findings `{ file, line, target, status, httpStatus, reason }` in input
 * order, where status is 'ok', 'broken', or 'skipped'.
 */
export async function checkExternalLinks(refs, options = {}) {
  const opts = { ...options };
  for (const [k, v] of Object.entries(DEFAULTS)) opts[k] = options[k] ?? v;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  const concurrency = Math.max(1, Math.floor(Number(opts.concurrency)) || 1);
  const ignore = (opts.ignorePatterns ?? []).map(toMatcher);

  // One check per unique URL key (fragments never reach the server, so they are dropped).
  const external = [];
  const results = new Map();
  const pending = [];
  for (const ref of refs ?? []) {
    const raw = typeof ref?.target === 'string' ? ref.target.trim() : '';
    if (!/^https?:\/\//i.test(raw)) continue;
    const url = parseUrl(raw);
    const key = url ? url.href : `invalid:${raw}`;
    external.push({ ref, key });
    if (results.has(key)) continue;
    if (ignore.some((m) => m(raw) || (url && m(url.href)))) results.set(key, skipped('matched ignore pattern'));
    else if (!url) results.set(key, broken(null, 'invalid URL'));
    else { results.set(key, null); pending.push(key); }
  }

  let next = 0;
  const worker = async () => {
    while (next < pending.length) {
      const key = pending[next++];
      results.set(key, await checkUrl(key, fetchImpl, opts));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));

  return external.map(({ ref, key }) => ({
    file: ref.file,
    line: ref.line,
    target: ref.target,
    ...results.get(key),
  }));
}

async function checkUrl(url, fetchImpl, opts) {
  const retries = Math.max(0, Math.floor(Number(opts.retries)) || 0);
  for (let attempt = 0; ; attempt++) {
    let result;
    try {
      const status = await request(url, fetchImpl, opts);
      result = status < 400 ? ok(status) : broken(status, `HTTP ${status}`);
      result.retryable = status === 429 || status >= 500;
    } catch (err) {
      result = broken(null, describeError(err, opts.timeoutMs));
      result.retryable = true;
    }
    const { retryable, ...finding } = result;
    if (!retryable || attempt >= retries) return finding;
    const delay = Number(opts.retryDelayMs) * 2 ** attempt;
    if (delay > 0) await sleep(delay);
  }
}

async function request(url, fetchImpl, opts) {
  const send = async (method) => {
    const res = await fetchImpl(url, {
      method,
      redirect: 'follow',
      headers: opts.headers,
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    await res.body?.cancel?.().catch(() => {}); // only the status matters
    return res.status;
  };
  const status = await send('HEAD');
  return HEAD_UNSUPPORTED.has(status) ? send('GET') : status;
}

function parseUrl(raw) {
  try {
    const url = new URL(raw);
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

function toMatcher(pattern) {
  if (pattern instanceof RegExp) {
    return (s) => { pattern.lastIndex = 0; return pattern.test(s); };
  }
  if (typeof pattern === 'string') return (s) => s.includes(pattern);
  throw new TypeError('ignorePatterns entries must be strings or RegExps');
}

function describeError(err, timeoutMs) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return `timed out after ${timeoutMs}ms`;
  const cause = err?.cause;
  const detail = cause?.code ?? cause?.message;
  const message = err?.message ?? String(err);
  return detail ? `${message} (${detail})` : message;
}

const ok = (httpStatus) => ({ status: 'ok', httpStatus, reason: null });
const broken = (httpStatus, reason) => ({ status: 'broken', httpStatus, reason });
const skipped = (reason) => ({ status: 'skipped', httpStatus: null, reason });
