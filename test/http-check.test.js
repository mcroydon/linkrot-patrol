import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkExternalLinks } from '../src/http-check.js';

// Offline fake fetch: `routes` maps URL -> handler(method, attempt, init) returning a
// status number, a Response, or throwing. Every call is recorded.
function fakeFetch(routes) {
  const calls = [];
  const counts = new Map();
  const fetchImpl = async (url, init) => {
    calls.push([init.method, url]);
    const n = (counts.get(url) ?? 0) + 1;
    counts.set(url, n);
    const handler = routes[url];
    if (!handler) throw new Error(`unexpected fetch: ${url}`);
    const out = await handler(init.method, n, init);
    return out instanceof Response ? out : new Response(null, { status: out });
  };
  return { fetchImpl, calls };
}

const brief = (findings) => findings.map((f) => [f.file, f.line, f.target, f.status, f.httpStatus, f.reason]);
const base = { retryDelayMs: 0 };

test('ignores non-http schemes and relative links, preserving input order', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://a.test/': () => 200, 'http://b.test/x': () => 404 });
  const findings = await checkExternalLinks([
    { file: 'a.md', line: 1, target: 'mailto:x@y.z' },
    { file: 'a.md', line: 2, target: 'https://a.test/' },
    { file: 'a.md', line: 3, target: './local.md' },
    { file: 'a.md', line: 4, target: 'ftp://files.test/f' },
    { file: 'b.md', line: 5, target: ' HTTP://b.test/x ' },
    { file: 'b.md', line: 6, target: '///cdn.test/x.js' },
    { file: 'b.md', line: 7, target: '/local' },
  ], { ...base, fetchImpl });
  assert.deepEqual(brief(findings), [
    ['a.md', 2, 'https://a.test/', 'ok', 200, null],
    ['b.md', 5, ' HTTP://b.test/x ', 'broken', 404, 'HTTP 404'],
  ]);
  assert.deepEqual(calls, [['HEAD', 'https://a.test/'], ['HEAD', 'http://b.test/x']]);
});

test('protocol-relative refs are fetched as https and reported as written', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://cdn.example.com/a.js': () => 200 });
  const findings = await checkExternalLinks([{ target: '//cdn.example.com/a.js' }], { ...base, fetchImpl });
  assert.deepEqual(calls, [['HEAD', 'https://cdn.example.com/a.js']]);
  assert.deepEqual(brief(findings), [[undefined, undefined, '//cdn.example.com/a.js', 'ok', 200, null]]);
});

test('protocol-relative and https forms of a URL share one fetch', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://x.test/a': () => 404 });
  const findings = await checkExternalLinks([
    { file: 'a.html', line: 1, target: '//x.test/a' },
    { file: 'a.html', line: 2, target: 'https://x.test/a' },
    { file: 'a.html', line: 3, target: '//x.test/a#frag' },
  ], { ...base, fetchImpl });
  assert.equal(calls.length, 1);
  assert.deepEqual(brief(findings), [
    ['a.html', 1, '//x.test/a', 'broken', 404, 'HTTP 404'],
    ['a.html', 2, 'https://x.test/a', 'broken', 404, 'HTTP 404'],
    ['a.html', 3, '//x.test/a#frag', 'broken', 404, 'HTTP 404'],
  ]);
});

test('ignore patterns apply to protocol-relative refs (raw and resolved)', async () => {
  const { fetchImpl, calls } = fakeFetch({});
  const findings = await checkExternalLinks([
    { file: 'a.html', line: 1, target: '//cdn.example.com/a.js' },
    { file: 'a.html', line: 2, target: '//other.test/b.js' },
  ], { ...base, fetchImpl, ignorePatterns: ['cdn.example.com', /^https:\/\/other\.test\//] });
  assert.equal(calls.length, 0);
  assert.deepEqual(findings.map((f) => f.status), ['skipped', 'skipped']);
});

test('identical URLs are fetched once and mapped to every location', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://dup.test/page': () => 410 });
  const findings = await checkExternalLinks([
    { file: 'a.md', line: 1, target: 'https://dup.test/page' },
    { file: 'b.md', line: 9, target: 'https://dup.test/page#section' },
    { file: 'c.md', line: 3, target: 'https://dup.test/page' },
  ], { ...base, fetchImpl });
  assert.equal(calls.length, 1);
  assert.deepEqual(brief(findings), [
    ['a.md', 1, 'https://dup.test/page', 'broken', 410, 'HTTP 410'],
    ['b.md', 9, 'https://dup.test/page#section', 'broken', 410, 'HTTP 410'],
    ['c.md', 3, 'https://dup.test/page', 'broken', 410, 'HTTP 410'],
  ]);
});

test('falls back to GET when HEAD returns 405 or 501', async () => {
  const { fetchImpl, calls } = fakeFetch({
    'https://405.test/': (m) => (m === 'HEAD' ? 405 : 200),
    'https://501.test/': (m) => (m === 'HEAD' ? 501 : new Response('body', { status: 200 })),
    'https://403.test/': () => 403,
  });
  const findings = await checkExternalLinks(
    ['https://405.test/', 'https://501.test/', 'https://403.test/'].map((target, i) => ({ file: 'x.md', line: i + 1, target })),
    { ...base, retries: 0, concurrency: 1, fetchImpl },
  );
  assert.deepEqual(findings.map((f) => [f.status, f.httpStatus]), [['ok', 200], ['ok', 200], ['broken', 403]]);
  assert.deepEqual(calls, [
    ['HEAD', 'https://405.test/'], ['GET', 'https://405.test/'],
    ['HEAD', 'https://501.test/'], ['GET', 'https://501.test/'],
    ['HEAD', 'https://403.test/'],
  ]);
});

test('retries 429, 5xx, and network errors up to the configured limit', async () => {
  const { fetchImpl, calls } = fakeFetch({
    'https://flaky.test/': (_m, n) => (n < 3 ? 503 : 200),
    'https://limited.test/': (_m, n) => (n === 1 ? 429 : 204),
    'https://net.test/': (_m, n) => {
      if (n === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      return 200;
    },
    'https://down.test/': () => 500,
    'https://dns.test/': () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); },
  });
  const urls = ['https://flaky.test/', 'https://limited.test/', 'https://net.test/', 'https://down.test/', 'https://dns.test/'];
  const findings = await checkExternalLinks(urls.map((target) => ({ file: 'r.md', line: 1, target })), { ...base, retries: 2, fetchImpl });
  assert.deepEqual(findings.map((f) => [f.status, f.httpStatus, f.reason]), [
    ['ok', 200, null],
    ['ok', 204, null],
    ['ok', 200, null],
    ['broken', 500, 'HTTP 500'],
    ['broken', null, 'fetch failed (ENOTFOUND)'],
  ]);
  const count = (u) => calls.filter(([, url]) => url === u).length;
  assert.deepEqual(urls.map(count), [3, 2, 2, 3, 3]);
});

test('retries: 0 disables retrying and 4xx (other than 429) is never retried', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://a.test/': () => 502, 'https://b.test/': () => 404 });
  const findings = await checkExternalLinks(
    [{ file: 'f', line: 1, target: 'https://a.test/' }, { file: 'f', line: 2, target: 'https://b.test/' }],
    { ...base, retries: 0, fetchImpl },
  );
  assert.deepEqual(findings.map((f) => f.httpStatus), [502, 404]);
  assert.equal(calls.length, 2);
  const again = fakeFetch({ 'https://b.test/': () => 404 });
  await checkExternalLinks([{ file: 'f', line: 2, target: 'https://b.test/' }], { ...base, retries: 5, fetchImpl: again.fetchImpl });
  assert.equal(again.calls.length, 1);
});

test('per-request timeout aborts hung requests via AbortSignal.timeout', async () => {
  let sawSignal = false;
  const { fetchImpl } = fakeFetch({
    'https://slow.test/': (_m, _n, init) => new Promise((_, reject) => {
      sawSignal = init.signal instanceof AbortSignal;
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    }),
  });
  const [finding] = await checkExternalLinks([{ file: 't.md', line: 7, target: 'https://slow.test/' }],
    { ...base, retries: 0, timeoutMs: 20, fetchImpl });
  assert.ok(sawSignal);
  assert.deepEqual(brief([finding]), [['t.md', 7, 'https://slow.test/', 'broken', null, 'timed out after 20ms']]);
});

test('bounded concurrency never exceeds the limit', async () => {
  let active = 0, peak = 0;
  const routes = {};
  const refs = [];
  for (let i = 0; i < 12; i++) {
    const url = `https://c${i}.test/`;
    refs.push({ file: 'c.md', line: i + 1, target: url });
    routes[url] = async () => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return 200;
    };
  }
  const { fetchImpl, calls } = fakeFetch(routes);
  const findings = await checkExternalLinks(refs, { ...base, concurrency: 3, fetchImpl });
  assert.equal(peak, 3);
  assert.equal(calls.length, 12);
  assert.ok(findings.every((f) => f.status === 'ok'));

  peak = 0;
  await checkExternalLinks(refs, { ...base, fetchImpl });
  assert.equal(peak, 5, 'default concurrency is 5');
});

test('ignorePatterns accept strings and RegExps and mark URLs skipped without fetching', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://keep.test/': () => 200 });
  const findings = await checkExternalLinks([
    { file: 'i.md', line: 1, target: 'https://localhost:8080/admin' },
    { file: 'i.md', line: 2, target: 'https://keep.test/' },
    { file: 'i.md', line: 3, target: 'https://www.linkedin.com/in/someone' },
    { file: 'i.md', line: 4, target: 'https://www.linkedin.com/in/someone' },
  ], { ...base, ignorePatterns: ['localhost', /linkedin\.com/g], fetchImpl });
  assert.deepEqual(findings.map((f) => [f.line, f.status, f.httpStatus, f.reason]), [
    [1, 'skipped', null, 'matched ignore pattern'],
    [2, 'ok', 200, null],
    [3, 'skipped', null, 'matched ignore pattern'],
    [4, 'skipped', null, 'matched ignore pattern'],
  ]);
  assert.deepEqual(calls, [['HEAD', 'https://keep.test/']]);
  await assert.rejects(checkExternalLinks([], { fetchImpl, ignorePatterns: [42] }), TypeError);
});

test('malformed http URLs are broken, empty input does nothing, and redirects are followed', async () => {
  let init;
  const { fetchImpl, calls } = fakeFetch({ 'https://r.test/': (_m, _n, i) => { init = i; return 200; } });
  assert.deepEqual(await checkExternalLinks([], { fetchImpl }), []);
  const findings = await checkExternalLinks([
    { file: 'm.md', line: 1, target: 'http://' },
    { file: 'm.md', line: 2, target: 'https://r.test/' },
  ], { ...base, fetchImpl, headers: { 'user-agent': 'linkrot-patrol' }, concurrency: undefined });
  assert.deepEqual(findings.map((f) => [f.status, f.reason]), [['broken', 'invalid URL'], ['ok', null]]);
  assert.equal(calls.length, 1);
  assert.equal(init.redirect, 'follow');
  assert.deepEqual(init.headers, { 'user-agent': 'linkrot-patrol' });
});

// --- checkRedirects ---------------------------------------------------------

const redirect = (status, location) => new Response(null, { status, headers: location ? { location } : {} });
const redir = { ...base, retries: 0, checkRedirects: true };
const checkOne = (target, fetchImpl, extra = {}) =>
  checkExternalLinks([{ file: 'r.md', line: 1, target }], { ...redir, fetchImpl, ...extra }).then(([f]) => f);

test('checkRedirects: a 301 chain ending in 200 is a warning with finalUrl and hop count', async () => {
  const { fetchImpl, calls } = fakeFetch({
    'https://old.test/a': () => redirect(301, 'https://mid.test/b'),
    'https://mid.test/b': () => redirect(302, 'https://new.test/c'),
    'https://new.test/c': (_m, _n, init) => { assert.equal(init.redirect, 'manual'); return 200; },
  });
  const f = await checkOne('https://old.test/a', fetchImpl);
  assert.deepEqual(
    [f.status, f.httpStatus, f.reason, f.finalUrl, f.redirects],
    ['warning', 200, 'permanent redirect (301) to https://new.test/c', 'https://new.test/c', 2],
  );
  assert.equal(calls.length, 3);
});

test('checkRedirects: a 308 with a relative Location resolves against the current URL', async () => {
  const { fetchImpl } = fakeFetch({
    'https://site.test/docs/old': () => redirect(308, '../guide/new?x=1'),
    'https://site.test/guide/new?x=1': () => 200,
  });
  const f = await checkOne('https://site.test/docs/old', fetchImpl);
  assert.equal(f.status, 'warning');
  assert.equal(f.reason, 'permanent redirect (308) to https://site.test/guide/new?x=1');
  assert.equal(f.finalUrl, 'https://site.test/guide/new?x=1');
  assert.equal(f.redirects, 1);
});

test('checkRedirects: temporary redirects stay ok but include finalUrl', async () => {
  const { fetchImpl } = fakeFetch({
    'https://t.test/': () => redirect(302, '/login'),
    'https://t.test/login': () => 200,
    'https://plain.test/': () => 200,
  });
  const f = await checkOne('https://t.test/', fetchImpl);
  assert.deepEqual([f.status, f.httpStatus, f.reason, f.finalUrl, f.redirects], ['ok', 200, null, 'https://t.test/login', 1]);
  const plain = await checkOne('https://plain.test/', fetchImpl);
  assert.equal(plain.finalUrl, undefined, 'no redirect, no finalUrl');
});

test('checkRedirects: a redirect ending in 404 is broken', async () => {
  const { fetchImpl } = fakeFetch({
    'https://gone.test/': () => redirect(301, 'https://gone.test/missing'),
    'https://gone.test/missing': () => 404,
  });
  const f = await checkOne('https://gone.test/', fetchImpl);
  assert.deepEqual([f.status, f.httpStatus, f.reason], ['broken', 404, 'HTTP 404']);
});

test('checkRedirects: loops and chains beyond maxRedirects are broken', async () => {
  const { fetchImpl, calls } = fakeFetch({
    'https://loop.test/a': () => redirect(302, 'https://loop.test/b'),
    'https://loop.test/b': () => redirect(302, 'https://loop.test/a'),
  });
  const f = await checkOne('https://loop.test/a', fetchImpl);
  assert.deepEqual([f.status, f.reason], ['broken', 'too many redirects']);
  assert.equal(calls.length, 11, 'default cap of 10 hops');

  const chain = fakeFetch({
    'https://c.test/1': () => redirect(301, '/2'),
    'https://c.test/2': () => redirect(301, '/3'),
    'https://c.test/3': () => 200,
  });
  assert.equal((await checkOne('https://c.test/1', chain.fetchImpl, { maxRedirects: 1 })).reason, 'too many redirects');
  assert.equal((await checkOne('https://c.test/1', chain.fetchImpl, { maxRedirects: 2 })).status, 'warning');
});

test('checkRedirects: a 3xx without Location is broken', async () => {
  const { fetchImpl } = fakeFetch({ 'https://noloc.test/': () => redirect(307) });
  const f = await checkOne('https://noloc.test/', fetchImpl);
  assert.deepEqual([f.status, f.httpStatus, f.reason], ['broken', 307, 'redirect without Location']);
});

test('checkRedirects: HEAD 405 falls back to GET mid-chain', async () => {
  const { fetchImpl, calls } = fakeFetch({
    'https://h.test/': () => redirect(301, 'https://h.test/next'),
    'https://h.test/next': (m) => (m === 'HEAD' ? 405 : redirect(302, 'https://h.test/end')),
    'https://h.test/end': () => 200,
  });
  const f = await checkOne('https://h.test/', fetchImpl);
  assert.deepEqual([f.status, f.finalUrl, f.redirects], ['warning', 'https://h.test/end', 2]);
  assert.deepEqual(calls, [
    ['HEAD', 'https://h.test/'], ['HEAD', 'https://h.test/next'], ['GET', 'https://h.test/next'], ['HEAD', 'https://h.test/end'],
  ]);
});

test('checkRedirects: transient failures mid-chain are retried', async () => {
  const { fetchImpl } = fakeFetch({
    'https://rt.test/': () => redirect(301, 'https://rt.test/x'),
    'https://rt.test/x': (_m, n) => (n === 1 ? 503 : 200),
  });
  const f = await checkOne('https://rt.test/', fetchImpl, { retries: 1 });
  assert.deepEqual([f.status, f.httpStatus], ['warning', 200]);
});

test('checkRedirects off: fetch follows redirects and findings have no redirect fields', async () => {
  const inits = [];
  const { fetchImpl } = fakeFetch({ 'https://off.test/': (_m, _n, init) => { inits.push(init); return 200; } });
  const f = await checkOne('https://off.test/', fetchImpl, { checkRedirects: false });
  assert.deepEqual(inits.map((i) => i.redirect), ['follow']);
  assert.deepEqual(Object.keys(f), ['file', 'line', 'target', 'status', 'httpStatus', 'reason']);
});

// --- acceptStatus -------------------------------------------------------------

test('acceptStatus: a listed 403 is ok with an accepted reason; unlisted it stays broken', async () => {
  const { fetchImpl } = fakeFetch({ 'https://bot.test/': () => 403 });
  const accepted = await checkOne('https://bot.test/', fetchImpl, { checkRedirects: false, acceptStatus: [403, 999] });
  assert.deepEqual([accepted.status, accepted.httpStatus, accepted.reason], ['ok', 403, 'accepted status 403']);
  const plain = await checkOne('https://bot.test/', fetchImpl, { checkRedirects: false });
  assert.deepEqual([plain.status, plain.httpStatus, plain.reason], ['broken', 403, 'HTTP 403']);
});

test('acceptStatus: accepted 503 is not retried and is not cached', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://busy.test/': () => 503 });
  const cache = new Map();
  const f = await checkOne('https://busy.test/', fetchImpl, { checkRedirects: false, retries: 3, acceptStatus: [503], cache });
  assert.deepEqual([f.status, f.httpStatus, f.reason], ['ok', 503, 'accepted status 503']);
  assert.equal(calls.length, 1);
  assert.equal(cache.size, 0);
});

test('acceptStatus: applies to the final status of a redirect chain, not the redirects', async () => {
  // `new Response` rejects status 999, so this stub returns plain response-like objects.
  const fetchImpl = async (url) => (url === 'https://a.test/'
    ? { status: 302, headers: new Headers({ location: 'https://b.test/' }), body: null }
    : { status: 999, headers: new Headers(), body: null });
  const f = await checkOne('https://a.test/', fetchImpl, { acceptStatus: [999, 302] });
  assert.deepEqual(
    [f.status, f.httpStatus, f.reason, f.finalUrl, f.redirects],
    ['ok', 999, 'accepted status 999', 'https://b.test/', 1],
  );
});

test('acceptStatus must be an array', async () => {
  await assert.rejects(checkExternalLinks([], { acceptStatus: '403' }), TypeError);
});

// --- cache --------------------------------------------------------------------

test('cache: hits skip fetching, misses are stored with now(), duplicates share one entry', async () => {
  const cache = new Map([['https://hit.test/', { status: 'ok', httpStatus: 204, reason: null, checkedAt: 1 }]]);
  const { fetchImpl, calls } = fakeFetch({ 'https://miss.test/': () => 200, 'https://bad.test/': () => 500 });
  const findings = await checkExternalLinks([
    { file: 'a.md', line: 1, target: 'https://hit.test/#x' },
    { file: 'a.md', line: 2, target: 'https://miss.test/' },
    { file: 'a.md', line: 3, target: 'https://miss.test/#y' },
    { file: 'a.md', line: 4, target: 'https://bad.test/' },
  ], { ...base, retries: 0, fetchImpl, cache, now: () => 42 });
  assert.deepEqual(brief(findings), [
    ['a.md', 1, 'https://hit.test/#x', 'ok', 204, null],
    ['a.md', 2, 'https://miss.test/', 'ok', 200, null],
    ['a.md', 3, 'https://miss.test/#y', 'ok', 200, null],
    ['a.md', 4, 'https://bad.test/', 'broken', 500, 'HTTP 500'],
  ]);
  assert.deepEqual(calls, [['HEAD', 'https://miss.test/'], ['HEAD', 'https://bad.test/']]);
  assert.deepEqual(cache.get('https://miss.test/'), { status: 'ok', httpStatus: 200, reason: null, checkedAt: 42 });
  assert.equal(cache.has('https://bad.test/'), false);
});

// --- Retry-After / rate limiting -------------------------------------------------

const limited = (status, retryAfter) =>
  new Response(null, { status, headers: retryAfter == null ? {} : { 'retry-after': retryAfter } });
const recordSleeps = () => {
  const delays = [];
  return { delays, sleepImpl: async (ms) => { delays.push(ms); } };
};
const checkRetry = (route, extra = {}) => {
  const { fetchImpl, calls } = fakeFetch({ 'https://rl.test/': route });
  const { delays, sleepImpl } = recordSleeps();
  return checkOne('https://rl.test/', fetchImpl, { checkRedirects: false, retryDelayMs: 100, retries: 2, sleepImpl, ...extra })
    .then((f) => ({ f, delays, calls }));
};

test('Retry-After: delta-seconds on 429 is honored before the next attempt', async () => {
  const { f, delays } = await checkRetry((_m, n) => (n === 1 ? limited(429, '2') : 200));
  assert.deepEqual([f.status, f.httpStatus, f.reason], ['ok', 200, null]);
  assert.deepEqual(delays, [2000]);
});

test('Retry-After: an HTTP-date is converted using the injected now clock', async () => {
  const now = () => Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
  const { f, delays } = await checkRetry(
    (_m, n) => (n === 1 ? limited(429, 'Wed, 21 Oct 2026 07:28:05 GMT') : 200),
    { now },
  );
  assert.equal(f.status, 'ok');
  assert.deepEqual(delays, [5000]);
});

test('Retry-After: values above maxRetryAfterMs, garbage, or negative fall back to backoff', async () => {
  const above = await checkRetry((_m, n) => (n < 3 ? limited(429, '31') : 200));
  assert.deepEqual(above.delays, [100, 200]);
  const capped = await checkRetry((_m, n) => (n === 1 ? limited(429, '3') : 200), { maxRetryAfterMs: 2000 });
  assert.deepEqual(capped.delays, [100]);
  const garbage = await checkRetry((_m, n) => (n < 3 ? limited(429, n === 1 ? 'soon' : '-5') : 200));
  assert.deepEqual(garbage.delays, [100, 200]);
  assert.equal(garbage.f.status, 'ok');
});

test('Retry-After is ignored on statuses other than 429/503', async () => {
  const { f, delays } = await checkRetry((_m, n) => (n === 1 ? limited(500, '7') : 200));
  assert.equal(f.status, 'ok');
  assert.deepEqual(delays, [100]);
});

test('persistent 429 is skipped as rate limited and never cached', async () => {
  const cache = new Map();
  const { f, delays, calls } = await checkRetry(() => limited(429, '1'), { cache });
  assert.deepEqual([f.status, f.httpStatus, f.reason], ['skipped', 429, 'rate limited (HTTP 429)']);
  assert.deepEqual(delays, [1000, 1000]);
  assert.equal(calls.length, 3);
  assert.equal(cache.size, 0);
  const once = await checkRetry(() => 429, { retries: 0, cache });
  assert.deepEqual([once.f.status, once.f.httpStatus], ['skipped', 429]);
  assert.equal(cache.size, 0);
});

test('429 followed by a persistent 5xx stays broken', async () => {
  const { f } = await checkRetry((_m, n) => (n === 1 ? 429 : 500));
  assert.deepEqual([f.status, f.httpStatus, f.reason], ['broken', 500, 'HTTP 500']);
});

test('503 with Retry-After honors the delay but stays broken when it persists', async () => {
  const { f, delays, calls } = await checkRetry(() => limited(503, '4'));
  assert.deepEqual([f.status, f.httpStatus, f.reason], ['broken', 503, 'HTTP 503']);
  assert.deepEqual(delays, [4000, 4000]);
  assert.equal(calls.length, 3);
});

// --- checkFragments -------------------------------------------------------------

const PAGE = '<html><body><h2 id="install">Install</h2><a name="legacy"></a>'
  + '<h2 id="user-content-usage">Usage</h2><p id="café">x</p></body></html>';
const html = (body = PAGE, type = 'text/html; charset=utf-8') =>
  new Response(body, { status: 200, headers: { 'content-type': type } });
const page = (body, type) => (method) => (method === 'GET' ? html(body, type) : 200);
const fragRefs = (...targets) => targets.map((target, i) => ({ file: 'a.md', line: i + 1, target }));

test('checkFragments off: the fragment is ignored and only one HEAD is made', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://d.test/p': page() });
  const findings = await checkExternalLinks(fragRefs('https://d.test/p#missing'), { ...base, fetchImpl });
  assert.deepEqual(brief(findings), [['a.md', 1, 'https://d.test/p#missing', 'ok', 200, null]]);
  assert.deepEqual(calls, [['HEAD', 'https://d.test/p']]);
});

test('checkFragments: id, <a name>, user-content-, and percent-decoded matches are ok; one GET per page', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://d.test/p': page() });
  const findings = await checkExternalLinks(
    fragRefs('https://d.test/p#install', 'https://d.test/p#legacy', 'https://d.test/p#usage', 'https://d.test/p#caf%C3%A9'),
    { ...base, fetchImpl, checkFragments: true },
  );
  assert.deepEqual(findings.map((f) => [f.status, f.reason]), [['ok', null], ['ok', null], ['ok', null], ['ok', null]]);
  assert.deepEqual(calls, [['HEAD', 'https://d.test/p'], ['GET', 'https://d.test/p']]);
});

test('checkFragments: a missing fragment is a warning with the same httpStatus', async () => {
  const { fetchImpl } = fakeFetch({ 'https://d.test/p': page() });
  const findings = await checkExternalLinks(fragRefs('https://d.test/p#missing-section', 'https://d.test/p'),
    { ...base, fetchImpl, checkFragments: true });
  assert.deepEqual(brief(findings), [
    ['a.md', 1, 'https://d.test/p#missing-section', 'warning', 200, 'fragment "#missing-section" not found'],
    ['a.md', 2, 'https://d.test/p', 'ok', 200, null],
  ]);
});

test('checkFragments: two fragments on the same URL cause exactly one GET', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://d.test/p': page() });
  const findings = await checkExternalLinks(fragRefs('https://d.test/p#install', 'https://d.test/p#nope'),
    { ...base, fetchImpl, checkFragments: true });
  assert.deepEqual(findings.map((f) => f.status), ['ok', 'warning']);
  assert.equal(calls.filter(([m]) => m === 'GET').length, 1);
});

test('checkFragments: xhtml pages are checked; non-HTML content types keep the original result', async () => {
  const { fetchImpl } = fakeFetch({
    'https://d.test/x': page(PAGE, 'application/xhtml+xml'),
    'https://d.test/f.pdf': page('<p id="a">', 'application/pdf'),
    'https://d.test/none': page('<p id="a">', ''),
  });
  const findings = await checkExternalLinks(
    fragRefs('https://d.test/x#nope', 'https://d.test/f.pdf#page=2', 'https://d.test/none#zz'),
    { ...base, fetchImpl, checkFragments: true },
  );
  assert.deepEqual(findings.map((f) => [f.status, f.reason]), [
    ['warning', 'fragment "#nope" not found'], ['ok', null], ['ok', null],
  ]);
});

test('checkFragments: #, #top, #!/route and #/route are skipped without a GET', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://d.test/app': page() });
  const findings = await checkExternalLinks(
    fragRefs('https://d.test/app#', 'https://d.test/app#top', 'https://d.test/app#!/route', 'https://d.test/app#/route'),
    { ...base, fetchImpl, checkFragments: true },
  );
  assert.deepEqual(findings.map((f) => f.status), ['ok', 'ok', 'ok', 'ok']);
  assert.deepEqual(calls, [['HEAD', 'https://d.test/app']]);
});

test('checkFragments: a broken base URL stays broken and no body GET is made', async () => {
  const { fetchImpl, calls } = fakeFetch({ 'https://d.test/gone': () => 404 });
  const findings = await checkExternalLinks(fragRefs('https://d.test/gone#install'),
    { ...base, retries: 0, fetchImpl, checkFragments: true });
  assert.deepEqual(brief(findings), [['a.md', 1, 'https://d.test/gone#install', 'broken', 404, 'HTTP 404']]);
  assert.deepEqual(calls, [['HEAD', 'https://d.test/gone']]);
});

test('checkFragments: a failing body GET leaves the base result unchanged', async () => {
  const { fetchImpl } = fakeFetch({
    'https://d.test/err': (method) => { if (method === 'GET') throw new Error('reset'); return 200; },
    'https://d.test/500': (method) => (method === 'GET' ? 500 : 200),
  });
  const findings = await checkExternalLinks(fragRefs('https://d.test/err#x', 'https://d.test/500#x'),
    { ...base, fetchImpl, checkFragments: true });
  assert.deepEqual(findings.map((f) => [f.status, f.httpStatus, f.reason]), [['ok', 200, null], ['ok', 200, null]]);
});

test('checkFragments: the cache only ever holds fragment-less base results', async () => {
  const cache = new Map();
  const { fetchImpl, calls } = fakeFetch({ 'https://d.test/p': page() });
  const opts = { ...base, fetchImpl, checkFragments: true, cache, now: () => 7 };
  const first = await checkExternalLinks(fragRefs('https://d.test/p#nope', 'https://d.test/p#install'), opts);
  assert.deepEqual(first.map((f) => f.status), ['warning', 'ok']);
  assert.deepEqual([...cache.entries()], [['https://d.test/p', { status: 'ok', httpStatus: 200, reason: null, checkedAt: 7 }]]);
  // A cache hit for the base URL still verifies fragments afresh.
  const second = await checkExternalLinks(fragRefs('https://d.test/p#nope'), opts);
  assert.equal(second[0].status, 'warning');
  assert.deepEqual(calls, [['HEAD', 'https://d.test/p'], ['GET', 'https://d.test/p'], ['GET', 'https://d.test/p']]);
  assert.deepEqual([...cache.keys()], ['https://d.test/p']);
});

test('Retry-After is read on the final hop when following redirects by hand', async () => {
  const { fetchImpl } = fakeFetch({
    'https://hop.test/': () => redirect(302, 'https://hop.test/end'),
    'https://hop.test/end': (_m, n) => (n === 1 ? limited(429, '3') : 200),
  });
  const { delays, sleepImpl } = recordSleeps();
  const f = await checkOne('https://hop.test/', fetchImpl, { retries: 1, sleepImpl });
  assert.deepEqual([f.status, f.finalUrl], ['ok', 'https://hop.test/end']);
  assert.deepEqual(delays, [3000]);
});
