// External link checker: verifies http(s) URLs with Node's built-in `fetch`.
// Identical URLs are fetched once; requests run with bounded concurrency, a
// per-request timeout, HEAD→GET fallback, and retries on transient failures.

import { setTimeout as sleep } from 'node:timers/promises';
import { parseHtml } from './local-check.js';

const DEFAULTS = { concurrency: 5, timeoutMs: 10_000, retries: 2, retryDelayMs: 500 };
const HEAD_UNSUPPORTED = new Set([405, 501]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PERMANENT_REDIRECTS = new Set([301, 308]);

/**
 * True when `target` is an absolute http(s) URL or a protocol-relative
 * reference (`//host/path`, but not `///path`).
 */
export function isExternalTarget(target) {
  const raw = typeof target === 'string' ? target.trim() : '';
  return /^https?:\/\//i.test(raw) || /^\/\/[^/]/.test(raw);
}

/**
 * Check every http/https reference in `refs` (`{ file, line, target }`);
 * protocol-relative refs (`//host/path`) are checked as https, while other
 * schemes and relative links are ignored. Findings keep `target` as written.
 * Options: `concurrency` (default 5), `timeoutMs` (per request, default 10000),
 * `retries` (extra attempts on 429/5xx/network errors, default 2),
 * `retryDelayMs` (base for exponential backoff, default 500),
 * `ignorePatterns` (strings matched as substrings, or RegExps), `headers`,
 * `fetchImpl` (defaults to global `fetch`), `checkRedirects` (follow redirects
 * by hand and warn on 301/308, default false), `maxRedirects` (default 10),
 * `cache` (a Map-like `get`/`set` store, e.g. from `loadCache`; only ok/warning
 * results are read from or written to it), and `now` (clock for cache
 * `checkedAt` timestamps, default `Date.now`), and `acceptStatus` (integer
 * HTTP statuses, e.g. `[403, 999]`, whose final non-redirect response counts as
 * ok with reason `accepted status <code>`; accepted statuses are never retried),
 * `maxRetryAfterMs` (cap on a 429/503 `Retry-After` wait, default 30000; larger,
 * missing, or invalid values fall back to the backoff), and `sleepImpl` (delay
 * function, default `node:timers/promises` setTimeout), and `checkFragments`
 * (default false: after a URL passes as ok/warning, GET its HTML once and turn
 * refs whose `#fragment` matches no `id`/`<a name>` into warnings with reason
 * `fragment "#x" not found`; `#`, `#top`, and `#!`/`#/` routes are skipped, and
 * fragment results are never cached). A URL whose every
 * attempt got HTTP 429 is `skipped` (reason `rate limited (HTTP 429)`).
 * Returns findings `{ file, line, target, status, httpStatus, reason }` in input
 * order, where status is 'ok', 'broken', 'warning', or 'skipped'. With
 * `checkRedirects`, redirected ok/warning findings also carry `finalUrl` and
 * `redirects` (hop count).
 */
export async function checkExternalLinks(refs, options = {}) {
  const opts = { ...options };
  for (const [k, v] of Object.entries(DEFAULTS)) opts[k] = options[k] ?? v;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  const concurrency = Math.max(1, Math.floor(Number(opts.concurrency)) || 1);
  const ignore = (opts.ignorePatterns ?? []).map(toMatcher);
  if (opts.acceptStatus != null && !Array.isArray(opts.acceptStatus)) throw new TypeError('acceptStatus must be an array');

  // One check per unique URL key (fragments never reach the server, so they are dropped).
  const external = [];
  const results = new Map();
  const pending = [];
  for (const ref of refs ?? []) {
    const raw = typeof ref?.target === 'string' ? ref.target.trim() : '';
    if (!isExternalTarget(raw)) continue;
    // Protocol-relative refs (`//host/path`) are fetched and deduplicated as https.
    const url = parseUrl(raw.startsWith('//') ? `https:${raw}` : raw);
    const key = url ? url.href : `invalid:${raw}`;
    external.push({ ref, key });
    if (results.has(key)) continue;
    if (ignore.some((m) => m(raw) || (url && m(url.href)))) results.set(key, skipped('matched ignore pattern'));
    else if (!url) results.set(key, broken(null, 'invalid URL'));
    else { results.set(key, null); pending.push(key); }
  }

  // Cached ok/warning results (stored under `r:`-prefixed keys when following
  // redirects by hand, since those findings differ) skip the network entirely.
  const cache = opts.cache;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const cacheKey = (key) => (opts.checkRedirects ? `r:${key}` : key);
  const toFetch = [];
  for (const key of pending) {
    const hit = cache?.get(cacheKey(key));
    if (hit && (hit.status === 'ok' || hit.status === 'warning')) {
      const { checkedAt, ...finding } = hit;
      results.set(key, finding);
    } else {
      toFetch.push(key);
    }
  }

  let next = 0;
  const worker = async () => {
    while (next < toFetch.length) {
      const key = toFetch[next++];
      const finding = await checkUrl(key, fetchImpl, opts);
      results.set(key, finding);
      // Accepted statuses are not cached, so dropping one from acceptStatus takes effect at once.
      const accepted = finding.reason?.startsWith('accepted status');
      if (cache && !accepted && (finding.status === 'ok' || finding.status === 'warning')) {
        cache.set(cacheKey(key), { ...finding, checkedAt: now() });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, toFetch.length) }, worker));

  // Optional second step: verify `#fragment`s against the anchors of HTML pages
  // whose base URL passed. Each page is fetched at most once; fragment results
  // are never cached.
  const anchorsByKey = new Map();
  if (opts.checkFragments) {
    const pages = [];
    for (const entry of external) {
      entry.fragment = checkableFragment(entry.ref.target);
      const base = results.get(entry.key);
      if (entry.fragment === null || !base || (base.status !== 'ok' && base.status !== 'warning')) continue;
      if (!anchorsByKey.has(entry.key)) { anchorsByKey.set(entry.key, null); pages.push(entry.key); }
    }
    let nextPage = 0;
    const pageWorker = async () => {
      while (nextPage < pages.length) {
        const key = pages[nextPage++];
        anchorsByKey.set(key, await fetchAnchors(results.get(key).finalUrl ?? key, fetchImpl, opts));
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, pages.length) }, pageWorker));
  }

  return external.map(({ ref, key, fragment }) => {
    const finding = { file: ref.file, line: ref.line, target: ref.target, ...results.get(key) };
    const anchors = fragment == null ? null : anchorsByKey.get(key);
    if (anchors && !fragmentMatches(fragment, anchors)) {
      finding.status = 'warning';
      finding.reason = `fragment "#${fragment}" not found`;
    }
    return finding;
  });
}

// The fragment of `target` as written, or null when it is absent or should not
// be verified (empty, `#top`, or an SPA hash route starting with `!` or `/`).
function checkableFragment(target) {
  const raw = typeof target === 'string' ? target.trim() : '';
  const i = raw.indexOf('#');
  if (i === -1) return null;
  const fragment = raw.slice(i + 1);
  if (fragment === '' || fragment.toLowerCase() === 'top' || /^[!/]/.test(fragment)) return null;
  return fragment;
}

function fragmentMatches(fragment, anchors) {
  let decoded = fragment;
  try { decoded = decodeURIComponent(fragment); } catch { /* keep the raw form */ }
  return [fragment, decoded].some((f) => anchors.has(f) || anchors.has(`user-content-${f}`));
}

// GET `url` and return the set of its HTML anchors (`id` and `<a name>`), or
// null when the request fails, the response is not ok, or it is not HTML.
async function fetchAnchors(url, fetchImpl, opts) {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: opts.checkRedirects ? 'manual' : 'follow',
      headers: opts.headers,
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    const type = String(res.headers?.get?.('content-type') ?? '').toLowerCase();
    if (!res.ok || !(type.includes('text/html') || type.includes('application/xhtml+xml'))) {
      await res.body?.cancel?.().catch(() => {});
      return null;
    }
    return parseHtml(await res.text()).ids;
  } catch {
    return null;
  }
}

async function checkUrl(url, fetchImpl, opts) {
  const retries = Math.max(0, Math.floor(Number(opts.retries)) || 0);
  const sleepImpl = typeof opts.sleepImpl === 'function' ? opts.sleepImpl : sleep;
  let rateLimited = true; // every attempt so far ended in HTTP 429
  for (let attempt = 0; ; attempt++) {
    let result;
    let retryAfter = null;
    try {
      const { status, reason, finalUrl, redirects, permanent, headers } = await request(url, fetchImpl, opts);
      if (status === 429 || status === 503) retryAfter = parseRetryAfter(headers?.get?.('retry-after'), opts);
      const accepted = !reason && opts.acceptStatus?.includes(status);
      if (reason) result = broken(status, reason);
      else if (accepted) result = { status: 'ok', httpStatus: status, reason: `accepted status ${status}` };
      else result = status < 400 ? ok(status) : broken(status, `HTTP ${status}`);
      result.retryable = !reason && !accepted && (status === 429 || status >= 500);
      if (redirects > 0 && result.status === 'ok') {
        if (permanent) Object.assign(result, { status: 'warning', reason: `permanent redirect (${permanent}) to ${finalUrl}` });
        Object.assign(result, { finalUrl, redirects });
      }
    } catch (err) {
      result = broken(null, describeError(err, opts.timeoutMs));
      result.retryable = true;
    }
    const { retryable, ...finding } = result;
    rateLimited &&= finding.status === 'broken' && finding.httpStatus === 429 && finding.reason === 'HTTP 429';
    if (!retryable || attempt >= retries) {
      return rateLimited ? { status: 'skipped', httpStatus: 429, reason: 'rate limited (HTTP 429)' } : finding;
    }
    const delay = retryAfter ?? Number(opts.retryDelayMs) * 2 ** attempt;
    if (delay > 0) await sleepImpl(delay);
  }
}

// Parse a Retry-After header (delta-seconds or HTTP-date) into milliseconds.
// Returns null when missing, unparseable, negative, or above `maxRetryAfterMs`
// (default 30000), so the caller falls back to exponential backoff.
function parseRetryAfter(value, opts) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  let ms;
  if (/^[+-]?\d+(\.\d+)?$/.test(text)) {
    ms = Number(text) * 1000;
  } else {
    const at = /[a-z]/i.test(text) ? Date.parse(text) : NaN;
    if (Number.isNaN(at)) return null;
    ms = at - (typeof opts.now === 'function' ? opts.now : Date.now)();
  }
  const cap = Number(opts.maxRetryAfterMs ?? 30_000);
  if (!Number.isFinite(ms) || ms < 0 || ms > cap) return null;
  return Math.ceil(ms);
}

// Resolves to `{ status, headers }`, plus `finalUrl`, `redirects` (hop count), and
// `permanent` (first 301/308 seen, or null) when following redirects by hand;
// `reason` is set when the redirect chain itself is broken.
async function request(url, fetchImpl, opts) {
  const manual = Boolean(opts.checkRedirects);
  const send = async (target, method) => {
    const res = await fetchImpl(target, {
      method,
      redirect: manual ? 'manual' : 'follow',
      headers: opts.headers,
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    await res.body?.cancel?.().catch(() => {}); // only the status (and Location) matter
    return res;
  };
  const hop = async (target) => {
    const res = await send(target, 'HEAD');
    return HEAD_UNSUPPORTED.has(res.status) ? send(target, 'GET') : res;
  };
  if (!manual) {
    const res = await hop(url);
    return { status: res.status, headers: res.headers };
  }

  const maxRedirects = Math.max(0, Math.floor(Number(opts.maxRedirects ?? 10)) || 0);
  let current = url;
  let redirects = 0;
  let permanent = null;
  for (;;) {
    const res = await hop(current);
    const { status, headers } = res;
    if (!REDIRECT_STATUSES.has(status)) return { status, headers, finalUrl: current, redirects, permanent };
    const location = res.headers?.get?.('location');
    if (!location) return { status, reason: 'redirect without Location' };
    if (redirects >= maxRedirects) return { status, reason: 'too many redirects' };
    if (!permanent && PERMANENT_REDIRECTS.has(status)) permanent = status;
    current = new URL(location, current).href;
    redirects++;
  }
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
