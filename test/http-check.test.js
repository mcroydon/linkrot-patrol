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
    { file: 'b.md', line: 6, target: '//cdn.test/x.js' },
  ], { ...base, fetchImpl });
  assert.deepEqual(brief(findings), [
    ['a.md', 2, 'https://a.test/', 'ok', 200, null],
    ['b.md', 5, ' HTTP://b.test/x ', 'broken', 404, 'HTTP 404'],
  ]);
  assert.deepEqual(calls, [['HEAD', 'https://a.test/'], ['HEAD', 'http://b.test/x']]);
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
