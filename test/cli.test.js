import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCliArgs, runCli, UsageError } from '../src/cli.js';

const HEAD = (extra = '') => [
  '<html><head>',
  '<meta property="og:title" content="Title">',
  '<meta property="og:description" content="Desc">',
  '<meta property="og:image" content="https://example.com/card.png">',
  extra,
  '<link rel="icon" href="/favicon.ico">',
  '</head><body><a href="index.md">home</a></body></html>',
].join('\n');

async function fixture(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'linkrot-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return dir;
}

function sink() {
  let data = '';
  return { write: (s) => { data += s; return true; }, get text() { return data; } };
}

async function run(argv, extra = {}) {
  const stdout = sink(), stderr = sink();
  const fetchImpl = extra.fetchImpl ?? (async () => { throw new Error('network disabled in tests'); });
  const code = await runCli(argv, { stdout, stderr, fetchImpl, ...extra });
  return { code, out: stdout.text, err: stderr.text };
}

test('parseCliArgs applies defaults', () => {
  const opts = parseCliArgs([]);
  assert.equal(opts.dir, '.');
  assert.equal(opts.format, 'text');
  assert.equal(opts.offline, false);
  assert.equal(opts.social, false);
  assert.equal(opts.strict, false);
  assert.equal(opts.onlyFailures, false);
  assert.equal(opts.timeoutMs, undefined);
  assert.deepEqual(opts.ignore, ['node_modules', '.git']);
});

test('parseCliArgs reads every option', () => {
  const opts = parseCliArgs(['site', '--format', 'json', '--offline', '--social', '--base-url', 'https://x.test/',
    '--only-failures', '--strict', '--timeout', '2500', '--ignore', 'drafts', '--ignore=vendor']);
  assert.equal(opts.dir, 'site');
  assert.equal(opts.format, 'json');
  assert.equal(opts.offline && opts.social && opts.strict && opts.onlyFailures, true);
  assert.equal(opts.baseUrl, 'https://x.test/');
  assert.equal(opts.timeoutMs, 2500);
  assert.deepEqual(opts.ignore, ['node_modules', '.git', 'drafts', 'vendor']);
});

test('parseCliArgs rejects invalid usage', () => {
  for (const argv of [
    ['--format', 'xml'], ['--timeout', 'abc'], ['--timeout', '0'], ['--timeout', '-5'],
    ['--bogus'], ['a', 'b'], ['--base-url', 'not a url'], ['--base-url', 'ftp://x.test/'], ['--format'],
  ]) {
    assert.throws(() => parseCliArgs(argv), UsageError, argv.join(' '));
  }
});

test('--help prints usage and exits 0', async () => {
  const { code, out } = await run(['--help']);
  assert.equal(code, 0);
  assert.match(out, /Usage: linkrot-patrol/);
});

test('invalid usage exits 2 with message on stderr', async () => {
  const { code, out, err } = await run(['--format', 'yaml']);
  assert.equal(code, 2);
  assert.equal(out, '');
  assert.match(err, /invalid --format "yaml"/);
});

test('missing directory exits 2', async (t) => {
  const dir = await fixture(t, {});
  const { code, err } = await run(['nope', '--offline'], { cwd: dir });
  assert.equal(code, 2);
  assert.match(err, /not a directory: nope/);
});

test('clean offline run exits 0 (text format, relative to cwd)', async (t) => {
  const dir = await fixture(t, { 'index.md': '[a](a.md)\n[ext](https://example.com/)\n', 'a.md': '# A\n' });
  const { code, out } = await run(['.', '--offline'], { cwd: dir });
  assert.equal(code, 0);
  assert.match(out, /index\.md\n\s+1 {2}OK +a\.md/);
  assert.doesNotMatch(out, /example\.com/);
  assert.match(out, /1 link checked: 1 ok, 0 broken, 0 warnings, 0 skipped/);
});

test('broken local link exits 1; --only-failures hides ok entries', async (t) => {
  const dir = await fixture(t, { 'index.md': '[a](a.md)\n[gone](missing.md)\n', 'a.md': '' });
  const full = await run([dir, '--offline']);
  assert.equal(full.code, 1);
  assert.match(full.out, /OK +a\.md/);
  assert.match(full.out, /BROKEN {2}missing\.md \(file not found: missing\.md\)/);
  const failures = await run([dir, '--offline', '--only-failures']);
  assert.equal(failures.code, 1);
  assert.doesNotMatch(failures.out, /OK +a\.md/);
  assert.match(failures.out, /BROKEN/);
});

test('--ignore skips named directories', async (t) => {
  const dir = await fixture(t, { 'index.md': '# ok\n', 'drafts/wip.md': '[x](nope.md)\n' });
  assert.equal((await run([dir, '--offline'])).code, 1);
  assert.equal((await run([dir, '--offline', '--ignore', 'drafts'])).code, 0);
});

test('json format reports summary and findings', async (t) => {
  const dir = await fixture(t, { 'index.md': '[gone](missing.md)\n' });
  const { code, out } = await run([dir, '--offline', '--format', 'json']);
  assert.equal(code, 1);
  const report = JSON.parse(out);
  assert.deepEqual(report.summary, { total: 1, ok: 0, broken: 1, warning: 0, skipped: 0 });
  assert.deepEqual(report.findings[0], {
    file: 'index.md', line: 1, target: 'missing.md', status: 'broken', reason: 'file not found: missing.md',
  });
});

test('markdown format renders a table', async (t) => {
  const dir = await fixture(t, { 'index.md': '[gone](missing.md)\n' });
  const { code, out } = await run([dir, '--offline', '--format', 'markdown']);
  assert.equal(code, 1);
  assert.match(out, /^## ❌ Link check report/);
  assert.match(out, /\| ❌ broken \| `index\.md` \| 1 \| `missing\.md` \|/);
});

test('--social audits HTML; warnings only fail with --strict', async (t) => {
  // favicon.ico must exist: the local checker verifies <link href="/favicon.ico"> too.
  const dir = await fixture(t, { 'index.md': '# Home\n', 'page.html': HEAD(), 'favicon.ico': '' });
  const lax = await run([dir, '--offline', '--social', '--only-failures']);
  assert.equal(lax.code, 0);
  assert.match(lax.out, /page\.html\n.*WARN {4}twitter:card \(missing twitter:card meta tag\)/);
  const strict = await run([dir, '--offline', '--social', '--strict']);
  assert.equal(strict.code, 1);
  const withoutSocial = await run([dir, '--offline', '--strict']);
  assert.equal(withoutSocial.code, 0);
});

test('--social with --base-url checks local favicon files', async (t) => {
  const tags = '<meta name="twitter:card" content="summary">';
  const dir = await fixture(t, { 'page.html': HEAD(tags), 'index.md': '' });
  const missing = await run([dir, '--offline', '--social', '--format', 'json', '--base-url', 'https://example.com/']);
  assert.equal(missing.code, 1);
  assert.ok(JSON.parse(missing.out).findings.some((f) => f.reason === 'icon file not found: favicon.ico'));
  await writeFile(path.join(dir, 'favicon.ico'), '');
  await writeFile(path.join(dir, 'card.png'), '');
  const present = await run([dir, '--offline', '--social', '--strict', '--base-url', 'https://example.com/']);
  assert.equal(present.code, 0);
});

test('external links are checked via fetchImpl unless --offline', async (t) => {
  const dir = await fixture(t, {
    'index.md': '[ok](https://example.com/ok)\n[bad](https://example.com/bad)\n',
    'page.html': '<a href="https://example.com/ok#frag">again</a>',
  });
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push([init.method, url]);
    return { status: url.endsWith('/bad') ? 404 : 200, body: null };
  };
  const { code, out } = await run([dir, '--format', 'json', '--timeout', '1000'], { fetchImpl });
  assert.equal(code, 1);
  assert.deepEqual(calls.sort(), [['HEAD', 'https://example.com/bad'], ['HEAD', 'https://example.com/ok']]);
  const report = JSON.parse(out);
  assert.deepEqual(report.findings.map((f) => [f.file, f.line, f.status]),
    [['index.md', 1, 'ok'], ['index.md', 2, 'broken'], ['page.html', 1, 'ok']]);
  assert.equal(report.findings[1].reason, 'HTTP 404');

  calls.length = 0;
  const offline = await run([dir, '--offline'], { fetchImpl });
  assert.equal(offline.code, 0);
  assert.equal(calls.length, 0);
});
