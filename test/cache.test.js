import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadCache, saveCache } from '../src/cache.js';
import { checkExternalLinks } from '../src/http-check.js';
import { runCli } from '../src/cli.js';

async function tempDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'linkrot-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Offline fake fetch: `routes` maps URL -> status, or a function returning a status/Response.
function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push([init.method, url]);
    const route = routes[url];
    if (route === undefined) throw new Error(`unexpected fetch: ${url}`);
    const out = typeof route === 'function' ? await route(init.method) : route;
    return out instanceof Response ? out : new Response(null, { status: out });
  };
  return { fetchImpl, calls };
}

function sink() {
  let data = '';
  return { write: (s) => { data += s; return true; }, get text() { return data; } };
}

const base = { retries: 0, retryDelayMs: 0 };
const T0 = 1_700_000_000_000;

const REFS = [
  { file: 'a.md', line: 1, target: 'https://ok.test/' },
  { file: 'a.md', line: 2, target: 'https://ok.test/#frag' },
  { file: 'a.md', line: 3, target: 'https://gone.test/' },
  { file: 'b.md', line: 1, target: 'https://skip.test/' },
  { file: 'b.md', line: 2, target: 'https://moved.test/' },
];
const ROUTES = {
  'https://ok.test/': 200,
  'https://gone.test/': 404,
  'https://moved.test/': () => new Response(null, { status: 301, headers: { location: 'https://new.test/' } }),
  'https://new.test/': 200,
};

test('a warm cache serves repeat checks with zero fetches and identical findings', async () => {
  const cache = new Map();
  const first = fakeFetch(ROUTES);
  const opts = { ...base, cache, now: () => T0 };
  const a = await checkExternalLinks(REFS.slice(0, 2), { ...opts, fetchImpl: first.fetchImpl });
  assert.equal(first.calls.length, 1);
  assert.deepEqual([...cache.keys()], ['https://ok.test/']);
  assert.equal(cache.get('https://ok.test/').checkedAt, T0);

  const second = fakeFetch(ROUTES);
  const b = await checkExternalLinks(REFS.slice(0, 2), { ...opts, fetchImpl: second.fetchImpl });
  assert.equal(second.calls.length, 0);
  assert.deepEqual(b, a);
  assert.ok(!('checkedAt' in b[0]));
});

test('warnings are cached with redirect details under r: keys; broken and skipped are never cached', async () => {
  const cache = new Map();
  const first = fakeFetch(ROUTES);
  const opts = { ...base, cache, now: () => T0, checkRedirects: true, ignorePatterns: ['skip.test'] };
  const a = await checkExternalLinks(REFS, { ...opts, fetchImpl: first.fetchImpl });
  assert.deepEqual(a.map((f) => f.status), ['ok', 'ok', 'broken', 'skipped', 'warning']);
  assert.deepEqual([...cache.keys()].sort(), ['r:https://moved.test/', 'r:https://ok.test/']);
  for (const entry of cache.values()) assert.ok(['ok', 'warning'].includes(entry.status));
  assert.equal(cache.get('r:https://moved.test/').finalUrl, 'https://new.test/');
  assert.equal(cache.get('r:https://moved.test/').redirects, 1);

  const second = fakeFetch(ROUTES);
  const b = await checkExternalLinks(REFS, { ...opts, fetchImpl: second.fetchImpl });
  assert.deepEqual(second.calls, [['HEAD', 'https://gone.test/']]);
  assert.deepEqual(b, a);
});

test('cache entries are kept separate for runs with and without checkRedirects', async () => {
  const cache = new Map();
  const refs = [REFS[0]];
  await checkExternalLinks(refs, { ...base, cache, fetchImpl: fakeFetch(ROUTES).fetchImpl });
  const redir = fakeFetch(ROUTES);
  await checkExternalLinks(refs, { ...base, cache, checkRedirects: true, fetchImpl: redir.fetchImpl });
  assert.equal(redir.calls.length, 1);
  assert.deepEqual([...cache.keys()].sort(), ['https://ok.test/', 'r:https://ok.test/']);
});

test('expired entries are dropped on load and re-fetched', async (t) => {
  const file = path.join(await tempDir(t), 'cache.json');
  const cache = new Map();
  await checkExternalLinks([REFS[0]], { ...base, cache, now: () => T0, fetchImpl: fakeFetch(ROUTES).fetchImpl });
  await saveCache(file, cache);

  const fresh = await loadCache(file, { now: T0 + 60_000, ttlSeconds: 60 });
  assert.equal(fresh.size, 1, 'exactly at the TTL boundary is still fresh');
  const warm = fakeFetch(ROUTES);
  await checkExternalLinks([REFS[0]], { ...base, cache: fresh, fetchImpl: warm.fetchImpl });
  assert.equal(warm.calls.length, 0);

  const expired = await loadCache(file, { now: T0 + 60_001, ttlSeconds: 60 });
  assert.equal(expired.size, 0);
  const cold = fakeFetch(ROUTES);
  await checkExternalLinks([REFS[0]], { ...base, cache: expired, now: () => T0 + 60_001, fetchImpl: cold.fetchImpl });
  assert.equal(cold.calls.length, 1);
  assert.equal(expired.get('https://ok.test/').checkedAt, T0 + 60_001);
});

test('missing, corrupt, wrong-version, and malformed cache files load as empty without throwing', async (t) => {
  const dir = await tempDir(t);
  const cases = {
    'corrupt.json': '{"version": 1, "entries": {',
    'not-json.json': 'hello',
    'wrong-version.json': JSON.stringify({ version: 2, entries: { 'https://ok.test/': { status: 'ok', httpStatus: 200, reason: null, checkedAt: T0 } } }),
    'null.json': 'null',
  };
  for (const [name, content] of Object.entries(cases)) {
    await writeFile(path.join(dir, name), content);
    const cache = await loadCache(path.join(dir, name), { now: T0 });
    assert.ok(cache instanceof Map, name);
    assert.equal(cache.size, 0, name);
  }
  assert.equal((await loadCache(path.join(dir, 'missing.json'))).size, 0);
});

test('saveCache -> loadCache round trip preserves entries and writes atomically', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'nested', 'cache.json');
  const entries = new Map([
    ['https://ok.test/', { status: 'ok', httpStatus: 200, reason: null, checkedAt: T0 }],
    ['r:https://moved.test/', {
      status: 'warning', httpStatus: 200, reason: 'permanent redirect (301) to https://new.test/',
      finalUrl: 'https://new.test/', redirects: 1, checkedAt: T0 - 1000,
    }],
  ]);
  await saveCache(file, entries);
  const raw = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(raw.version, 1);
  assert.deepEqual(Object.keys(raw.entries).sort(), ['https://ok.test/', 'r:https://moved.test/']);
  assert.deepEqual(await loadCache(file, { now: T0 }), entries);
  assert.deepEqual(await readdir(path.join(dir, 'nested')), ['cache.json'], 'no temp files left behind');
});

// --- CLI ---------------------------------------------------------------------

async function run(argv, extra = {}) {
  const stdout = sink(), stderr = sink();
  const fetchImpl = extra.fetchImpl ?? (async () => { throw new Error('network disabled in tests'); });
  const code = await runCli(argv, { stdout, stderr, fetchImpl, ...extra });
  return { code, out: stdout.text, err: stderr.text };
}

test('CLI: --cache-ttl must be a positive integer', async () => {
  for (const value of ['0', '-5', 'abc', '1.5', '']) {
    const { code, err } = await run(['--offline', `--cache-ttl=${value}`]);
    assert.equal(code, 2, value);
    assert.match(err, /--cache-ttl/, value);
    assert.match(err, /Usage: linkrot-patrol/, value);
  }
  for (const argv of [['--cache-ttl', '0'], ['--cache-ttl', '-5'], ['--cache-ttl', 'abc']]) {
    assert.equal((await run(['--offline', ...argv])).code, 2, argv.join(' '));
  }
});

test('CLI: --offline never reads or writes the cache', async (t) => {
  const dir = await tempDir(t);
  await writeFile(path.join(dir, 'index.md'), '[x](https://ok.test/)\n');
  const { code } = await run([dir, '--offline', '--cache', 'f.json']);
  assert.equal(code, 0);
  assert.equal(existsSync(path.join(dir, 'f.json')), false);
});

test('CLI: --cache writes the cache file relative to the project root and the next run makes no fetches', async (t) => {
  const dir = await tempDir(t);
  await writeFile(path.join(dir, 'index.md'), '[x](https://ok.test/)\n[y](https://gone.test/)\n');
  const now = () => T0;
  const first = fakeFetch(ROUTES);
  const a = await run([dir, '--cache', '.cache/links.json', '--format', 'json'], { fetchImpl: first.fetchImpl, now });
  assert.equal(a.code, 1);
  assert.equal(first.calls.length, 2);
  const file = path.join(dir, '.cache', 'links.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(saved.entries), ['https://ok.test/']);
  assert.equal(saved.entries['https://ok.test/'].checkedAt, T0);

  const second = fakeFetch(ROUTES);
  const b = await run([dir, '--cache', '.cache/links.json', '--format', 'json'], { fetchImpl: second.fetchImpl, now });
  assert.deepEqual(second.calls, [['HEAD', 'https://gone.test/']], 'only the broken link is re-checked');
  assert.equal(b.out, a.out);
});

test('CLI: cache and cacheTtl config keys are honored', async (t) => {
  const dir = await tempDir(t);
  await writeFile(path.join(dir, 'index.md'), '[x](https://ok.test/)\n');
  await writeFile(path.join(dir, '.linkrotpatrol.json'), JSON.stringify({ cache: 'c.json', cacheTtl: 5 }));
  await run([dir], { fetchImpl: fakeFetch(ROUTES).fetchImpl, now: () => T0 });
  assert.ok(existsSync(path.join(dir, 'c.json')));
  const warm = fakeFetch(ROUTES);
  await run([dir], { fetchImpl: warm.fetchImpl, now: () => T0 + 5_000 });
  assert.equal(warm.calls.length, 0);
  const cold = fakeFetch(ROUTES);
  await run([dir], { fetchImpl: cold.fetchImpl, now: () => T0 + 5_001 });
  assert.equal(cold.calls.length, 1);
});
