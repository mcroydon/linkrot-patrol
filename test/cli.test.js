import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCliArgs, runCli, UsageError, USAGE } from '../src/cli.js';
import { checkLocalLinks } from '../src/local-check.js';
import { formatText } from '../src/report.js';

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

const PKG_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

test('--version and -V print the package version and exit 0', async () => {
  for (const flag of ['--version', '-V']) {
    const { code, out, err } = await run([flag]);
    assert.equal(code, 0, flag);
    assert.equal(out, `${PKG_VERSION}\n`, flag);
    assert.equal(err, '', flag);
  }
});

test('parseCliArgs exposes version', () => {
  assert.equal(parseCliArgs([]).version, false);
  assert.equal(parseCliArgs(['-V']).version, true);
});

test('--version skips path validation', async () => {
  const { code, out } = await run(['does-not-exist-linkrot', '--version']);
  assert.equal(code, 0);
  assert.equal(out, `${PKG_VERSION}\n`);
});

test('--help wins over --version', async () => {
  const { code, out } = await run(['--help', '--version']);
  assert.equal(code, 0);
  assert.equal(out, USAGE);
});

test('--version with an unknown flag is a usage error', async () => {
  const { code, out } = await run(['--version', '--bogus']);
  assert.equal(code, 2);
  assert.equal(out, '');
});

test('USAGE documents --version and spaces --ignore <pattern>', () => {
  assert.match(USAGE, /-V, --version/);
  assert.ok(USAGE.includes('--ignore <pattern>'));
  assert.ok(!USAGE.includes('--ignore<pattern>'));
});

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
    ['--bogus'], ['--base-url', 'not a url'], ['--base-url', 'ftp://x.test/'], ['--format'],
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

test('parseCliArgs collects every positional into targets; dir is the first', () => {
  assert.deepEqual(parseCliArgs([]).targets, ['.']);
  const opts = parseCliArgs(['README.md', '--offline', 'docs/guide.md', 'site']);
  assert.deepEqual(opts.targets, ['README.md', 'docs/guide.md', 'site']);
  assert.equal(opts.dir, 'README.md');
});

test('parseCliArgs parses --cache and --cache-ttl (default 86400) and marks them explicit', () => {
  const defaults = parseCliArgs([]);
  assert.equal(defaults.cache, undefined);
  assert.equal(defaults.cacheTtl, 86400);
  assert.ok(!defaults.explicit.has('cacheTtl'));
  const opts = parseCliArgs(['--cache', 'c.json', '--cache-ttl', '3600']);
  assert.equal(opts.cache, 'c.json');
  assert.equal(opts.cacheTtl, 3600);
  assert.ok(opts.explicit.has('cache') && opts.explicit.has('cacheTtl'));
  assert.throws(() => parseCliArgs(['--cache-ttl', 'abc']), UsageError);
  assert.throws(() => parseCliArgs(['--cache', ' ']), UsageError);
  assert.ok(USAGE.includes('--cache <file>') && USAGE.includes('--cache-ttl <seconds>'));
});

test('missing target or unsupported file type exits 2', async (t) => {
  const dir = await fixture(t, { 'notes.txt': 'hi\n', 'index.md': '# ok\n' });
  const missing = await run(['index.md', 'nope', '--offline'], { cwd: dir });
  assert.deepEqual([missing.code, missing.out, missing.err], [2, '', 'linkrot-patrol: no such file or directory: nope\n']);
  const txt = await run(['notes.txt', '--offline'], { cwd: dir });
  assert.deepEqual([txt.code, txt.out, txt.err], [2, '', 'linkrot-patrol: unsupported file type: notes.txt\n']);
});

test('a single .css file target is accepted and its broken url() exits 1', async (t) => {
  const dir = await fixture(t, {
    'style.css': '.a { background: url(img/ok.png); }\n.b { background: url(img/missing.png); }\n',
    'img/ok.png': '',
  });
  const { code, out, err } = await run(['style.css', '--offline'], { cwd: dir });
  assert.equal(code, 1);
  assert.equal(err, '');
  assert.match(out, /style\.css/);
  assert.match(out, /img\/missing\.png/);
  const json = await run(['style.css', '--offline', '--format', 'json'], { cwd: dir });
  assert.equal(json.code, 1);
  assert.match(json.out, /"file":\s*"style\.css"/);
});

test('--offline still reports undefined Markdown reference labels', async (t) => {
  const dir = await fixture(t, { 'doc.md': '# Doc\n\nRead [the guide][gude].\n\n[guide]: guide.md\n' });
  const { code, out, err } = await run([dir, '--offline', '--format', 'json']);
  assert.equal(code, 1);
  assert.equal(err, '');
  assert.deepEqual(JSON.parse(out).findings, [{
    file: 'doc.md', line: 3, target: '[gude]', status: 'broken', reason: 'undefined reference label "gude"',
  }]);
});

test('external http(s) url() refs in .css files are checked online', async (t) => {
  const dir = await fixture(t, {
    'site/main.css': '@font-face { src: url(https://cdn.example/x.woff2); }\n.a { background: url(//cdn.example/y.png); }\n',
  });
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return { status: 200, body: null }; };
  const { code } = await run(['site'], { cwd: dir, fetchImpl });
  assert.equal(code, 0);
  assert.deepEqual(calls.sort(), ['https://cdn.example/x.woff2', 'https://cdn.example/y.png']);
});

test('protocol-relative refs are checked as https online and ignored offline', async (t) => {
  const dir = await fixture(t, {
    'page.html': '<html><body>\n<script src="//cdn.test/x.js"></script>\n</body></html>\n',
  });
  const calls = [];
  const notFound = async (url) => { calls.push(url); return { status: 404, body: null }; };
  const online = await run(['page.html', '--format', 'json'], { cwd: dir, fetchImpl: notFound });
  assert.equal(online.code, 1);
  assert.deepEqual(calls, ['https://cdn.test/x.js']);
  assert.deepEqual(JSON.parse(online.out).findings.map((f) => [f.file, f.line, f.target, f.status]),
    [['page.html', 2, '//cdn.test/x.js', 'broken']]);

  const offline = await run(['page.html', '--offline', '--format', 'json'], { cwd: dir, fetchImpl: notFound });
  assert.equal(offline.code, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(offline.out).findings, []);
});

test('a single Markdown file target reports only its links, relative to cwd', async (t) => {
  const dir = await fixture(t, {
    'docs/guide.md': '[a](a.md)\n[gone](missing.md)\n', 'docs/a.md': '# A\n', 'README.md': '[x](nope.md)\n',
  });
  const { code, out } = await run(['docs/guide.md', '--offline', '--format', 'json'], { cwd: dir });
  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(out).findings.map((f) => [f.file, f.line, f.target, f.status, f.reason]), [
    ['docs/guide.md', 1, 'a.md', 'ok', null],
    ['docs/guide.md', 2, 'missing.md', 'broken', 'file not found: docs/missing.md'],
  ]);
});

test('file and directory targets are de-duplicated and sorted', async (t) => {
  const dir = await fixture(t, {
    'b.md': '[a](a.md)\n', 'a.md': '[b](b.md)\n', 'docs/x.md': '[a](../a.md)\n', 'docs/node_modules/y.md': '[z](z.md)\n',
    'other.md': '[gone](missing.md)\n',
  });
  const { code, out } = await run(['b.md', 'docs', 'a.md', 'docs/x.md', './a.md', '--offline', '--format', 'json'], { cwd: dir });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out).findings.map((f) => [f.file, f.target]),
    [['a.md', 'b.md'], ['b.md', 'a.md'], ['docs/x.md', '../a.md']]);
});

test('file targets resolve anchors in non-targeted files', async (t) => {
  const dir = await fixture(t, {
    'guide.md': '[ok](other.md#intro)\n[bad](other.md#nope)\n[home](/site/)\n',
    'other.md': '# Intro\n[x](missing.md)\n',
    'site/index.html': '<p>home</p>',
  });
  const { code, out } = await run(['guide.md', '--offline', '--format', 'json'], { cwd: dir });
  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(out).findings.map((f) => [f.file, f.target, f.status, f.reason]), [
    ['guide.md', 'other.md#intro', 'ok', null],
    ['guide.md', 'other.md#nope', 'broken', 'anchor #nope not found in other.md'],
    ['guide.md', '/site/', 'ok', null],
  ]);
});

test('a lone directory target keeps the directory as root (output unchanged)', async (t) => {
  const dir = await fixture(t, {
    'site/index.md': '[a](sub/a.md#a)\n[abs](/sub/a.md)\n[gone](missing.md)\n', 'site/sub/a.md': '# A\n[up](../index.md)\n',
  });
  const expected = formatText(await checkLocalLinks(path.join(dir, 'site')), { onlyFailures: false });
  for (const [argv, cwd] of [[['site'], dir], [['.'], path.join(dir, 'site')], [[path.join(dir, 'site')], dir]]) {
    const { code, out } = await run([...argv, '--offline'], { cwd });
    assert.equal(code, 1);
    assert.equal(out, expected);
  }
  assert.match(expected, /(^|\n)index\.md\n/);
  assert.match(expected, /sub\/a\.md\n/);
});

test('external refs from file targets are passed to fetchImpl', async (t) => {
  const dir = await fixture(t, {
    'README.md': '[a](https://example.com/a)\n',
    'docs/page.html': '<a href="https://example.com/b">b</a>',
    'docs/skip.md': '[c](https://example.com/c)\n',
  });
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return { status: 200, body: null }; };
  const { code, out } = await run(['docs/page.html', 'README.md', '--format', 'json'], { cwd: dir, fetchImpl });
  assert.equal(code, 0);
  assert.deepEqual(calls.sort(), ['https://example.com/a', 'https://example.com/b']);
  assert.deepEqual(JSON.parse(out).findings.map((f) => [f.file, f.target]),
    [['README.md', 'https://example.com/a'], ['docs/page.html', 'https://example.com/b']]);
});

test('relative refs under an absolute http(s) <base href> are checked as external URLs', async (t) => {
  const dir = await fixture(t, {
    'page.html': '<base href="https://example.com/docs/">\n<img src="img/a.png"> <a href="#top">t</a>\n',
    'notes.md': '<base href="https://example.com/">\n[x](missing.md)\n',
  });
  const offline = await run(['--offline', '--format', 'json'], { cwd: dir });
  assert.deepEqual(JSON.parse(offline.out).findings.map((f) => [f.file, f.target, f.status]),
    [['notes.md', 'missing.md', 'broken'], ['page.html', '#top', 'ok']]);

  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return { status: 200, body: null }; };
  const online = await run(['page.html', '--format', 'json'], { cwd: dir, fetchImpl });
  assert.equal(online.code, 0);
  assert.deepEqual(calls, ['https://example.com/docs/img/a.png']);
  assert.ok(JSON.parse(online.out).findings.some((f) => f.target === 'https://example.com/docs/img/a.png' && f.line === 2));
});

test('--social runs only on directory targets', async (t) => {
  // With cwd as root, /favicon.ico resolves to the top-level file.
  const dir = await fixture(t, {
    'site/page.html': HEAD().replace('index.md', 'page.html'), 'site/favicon.ico': '', 'favicon.ico': '',
  });
  const fileOnly = await run(['site/page.html', '--offline', '--social', '--strict'], { cwd: dir });
  assert.equal(fileOnly.code, 0);
  const mixed = await run(['site/page.html', 'site', '--offline', '--social', '--format', 'json'], { cwd: dir });
  assert.ok(JSON.parse(mixed.out).findings.some((f) => f.file === 'site/page.html' && f.status === 'warning'));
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

test('github format emits one ::error annotation per broken link', async (t) => {
  const dir = await fixture(t, { 'index.md': '[gone](missing.md)\n' });
  const { code, out } = await run([dir, '--offline', '--format', 'github']); // run() wraps runCli
  assert.equal(code, 1);
  const errors = out.split('\n').filter((l) => l.startsWith('::error file='));
  assert.deepEqual(errors, ['::error file=index.md,line=1,title=Broken link::missing.md: file not found: missing.md']);
  assert.match(out, /1 link checked: 0 ok, 1 broken/);
});

test('sarif format emits one error result for a broken link', async (t) => {
  const dir = await fixture(t, { 'docs/a b.md': '# A\n\n[gone](missing.md)\n' });
  const { code, out } = await run([dir, '--offline', '--format', 'sarif']);
  assert.equal(code, 1);
  const { version, runs } = JSON.parse(out);
  assert.equal(version, '2.1.0');
  assert.equal(runs[0].results.length, 1);
  const [result] = runs[0].results;
  assert.equal(result.level, 'error');
  assert.equal(result.ruleId, 'linkrot/broken-link');
  assert.match(result.message.text, /^missing\.md: file not found/);
  assert.deepEqual(result.locations[0].physicalLocation, {
    artifactLocation: { uri: 'docs/a%20b.md', uriBaseId: '%SRCROOT%' },
    region: { startLine: 3 },
  });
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

test('--check-redirects warns on permanent redirects; --strict turns that into exit 1', async (t) => {
  const dir = await fixture(t, { 'index.md': '[moved](https://example.com/old)\n' });
  const inits = [];
  const fetchImpl = async (url, init) => {
    inits.push(init.redirect);
    if (url === 'https://example.com/old') return new Response(null, { status: 301, headers: { location: '/new' } });
    return new Response(null, { status: 200 });
  };
  const strict = await run([dir, '--check-redirects', '--strict'], { fetchImpl });
  assert.equal(strict.code, 1);
  assert.match(strict.out, /permanent redirect \(301\) to https:\/\/example\.com\/new/);

  const lenient = await run([dir, '--check-redirects', '--format', 'json'], { fetchImpl });
  assert.equal(lenient.code, 0);
  const [finding] = JSON.parse(lenient.out).findings;
  assert.deepEqual([finding.status, finding.finalUrl, finding.redirects], ['warning', 'https://example.com/new', 1]);

  inits.length = 0;
  assert.equal((await run([dir, '--strict'], { fetchImpl })).code, 0, 'without the flag redirects are not inspected');
  assert.deepEqual(inits, ['follow']);

  const cfgDir = await fixture(t, {
    'index.md': '[moved](https://example.com/old)\n', '.linkrotpatrol.json': JSON.stringify({ checkRedirects: true, strict: true }),
  });
  assert.equal((await run([cfgDir], { fetchImpl })).code, 1);
});

test('parseCliArgs records explicit flags and new options', () => {
  const opts = parseCliArgs(['--format=json', '--strict', '--ignore-url', 'a.test', '--ignore-url=b.test',
    '--sitemap', '--config', 'cfg.json', '--timeout', '5']);
  assert.deepEqual([...opts.explicit].sort(), ['format', 'strict', 'timeoutMs']);
  assert.deepEqual(opts.ignorePatterns, ['a.test', 'b.test']);
  assert.equal(opts.sitemap, true);
  assert.equal(opts.config, 'cfg.json');
  const defaults = parseCliArgs([]);
  assert.equal(defaults.explicit.size, 0);
  assert.deepEqual(defaults.ignorePatterns, []);
  assert.equal(defaults.sitemap, false);
  assert.equal(defaults.config, undefined);
  assert.throws(() => parseCliArgs(['--config', '']), UsageError);
  assert.throws(() => parseCliArgs(['--config']), UsageError);
});

test('--help documents the new flags', async () => {
  const { out } = await run(['--help']);
  for (const flag of ['--config <path>', '--sitemap', '--ignore-url <pattern>']) assert.ok(out.includes(flag), flag);
});

test('default .linkrotpatrol.json in dir is loaded', async (t) => {
  const dir = await fixture(t, {
    '.linkrotpatrol.json': JSON.stringify({ offline: true, format: 'json', ignore: ['drafts'] }),
    'index.md': '[ext](https://example.com/)\n',
    'drafts/wip.md': '[x](nope.md)\n',
  });
  const { code, out } = await run([dir]); // fetchImpl throws, so offline must come from config
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out).summary, { total: 0, ok: 0, broken: 0, warning: 0, skipped: 0 });
});

test('explicit CLI flags override config; unset flags take config values', async (t) => {
  const dir = await fixture(t, {
    '.linkrotpatrol.json': JSON.stringify({ offline: true, format: 'json', strict: true }),
    'index.md': '[gone](missing.md)\n',
  });
  const viaConfig = await run([dir]);
  assert.equal(viaConfig.code, 1);
  assert.equal(JSON.parse(viaConfig.out).summary.broken, 1);
  const viaFlag = await run([dir, '--format', 'text']);
  assert.match(viaFlag.out, /BROKEN {2}missing\.md/);
});

test('--config loads an explicit path relative to cwd', async (t) => {
  const dir = await fixture(t, {
    'conf/custom.json': JSON.stringify({ offline: true, format: 'markdown' }),
    '.linkrotpatrol.json': JSON.stringify({ format: 'json' }),
    'site/index.md': '# hi\n',
  });
  const { code, out } = await run(['site', '--config', 'conf/custom.json'], { cwd: dir });
  assert.equal(code, 0);
  assert.match(out, /^## .*Link check report/);
});

test('invalid or missing config exits 2 with a clear message', async (t) => {
  const cases = [
    [{ '.linkrotpatrol.json': '{ nope' }, [], /invalid config: .*invalid JSON/],
    [{ '.linkrotpatrol.json': '{"bogus": 1}' }, [], /invalid config: .*unknown option "bogus"/],
    [{ '.linkrotpatrol.json': '{"strict": "yes"}' }, [], /invalid config: .*"strict" must be a boolean/],
    [{ '.linkrotpatrol.json': '{"baseUrl": "ftp://x.test/"}' }, [], /invalid config: baseUrl must be an absolute http\(s\) URL/],
    [{}, ['--config', 'absent.json'], /invalid config: .*config file not found/],
  ];
  for (const [files, extra, pattern] of cases) {
    const dir = await fixture(t, { 'index.md': '# ok\n', ...files });
    const { code, out, err } = await run([dir, '--offline', ...extra], { cwd: dir });
    assert.equal(code, 2, String(pattern));
    assert.equal(out, '');
    assert.match(err, pattern);
  }
});

test('--sitemap audits sitemap.xml and includes findings', async (t) => {
  const sitemap = [
    '<?xml version="1.0"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    '<url><loc>https://example.com/</loc></url>',
    '<url><loc>https://example.com/gone</loc></url>',
    '</urlset>',
  ].join('\n');
  const dir = await fixture(t, { 'index.html': '<p>home</p>', 'sitemap.xml': sitemap });
  const without = await run([dir, '--offline', '--base-url', 'https://example.com/']);
  assert.equal(without.code, 0);
  const { code, out } = await run([dir, '--offline', '--sitemap', '--format', 'json', '--base-url', 'https://example.com/']);
  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(out).findings.map((f) => [f.file, f.line, f.status, f.reason]), [
    ['sitemap.xml', 3, 'ok', null],
    ['sitemap.xml', 4, 'broken', 'local page not found: gone'],
  ]);
});

test('--sitemap can be enabled from config and uses config baseUrl', async (t) => {
  const dir = await fixture(t, {
    '.linkrotpatrol.json': JSON.stringify({ offline: true, baseUrl: 'https://example.com/docs/' }),
    'sitemap.xml': '<urlset><url><loc>https://example.com/docs/a</loc></url></urlset>',
    'a.html': '',
  });
  const { code, out } = await run([dir, '--sitemap', '--format', 'json']);
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out).findings.map((f) => [f.target, f.status]), [['https://example.com/docs/a', 'ok']]);
});

test('--ignore-url combines with config ignorePatterns to skip external URLs', async (t) => {
  const dir = await fixture(t, {
    '.linkrotpatrol.json': JSON.stringify({ ignorePatterns: ['flaky.test'] }),
    'index.md': '[a](https://flaky.test/x)\n[b](https://private.test/y)\n[c](https://example.com/z)\n',
  });
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return { status: 200, body: null }; };
  const { code, out } = await run([dir, '--format', 'json', '--ignore-url', 'private.test'], { fetchImpl });
  assert.equal(code, 0);
  assert.deepEqual(calls, ['https://example.com/z']);
  assert.deepEqual(JSON.parse(out).findings.map((f) => f.status), ['skipped', 'skipped', 'ok']);
});

// fetchImpl stub whose calls stay in flight on deferred promises (released on a
// later macrotask), recording the peak number of simultaneous calls.
function trackingFetch() {
  const state = { inFlight: 0, peak: 0, calls: 0 };
  state.fetchImpl = async () => {
    state.calls++;
    state.peak = Math.max(state.peak, ++state.inFlight);
    let resolve;
    const deferred = new Promise((r) => { resolve = r; });
    setImmediate(resolve);
    await deferred;
    state.inFlight--;
    return { status: 200, body: null };
  };
  return state;
}

const SIX_URLS = Array.from({ length: 6 }, (_, i) => `[l${i}](https://example.com/p${i})`).join('\n') + '\n';

test('parseCliArgs returns maxConcurrency and quiet', () => {
  const opts = parseCliArgs(['--max-concurrency', '3', '--quiet']);
  assert.equal(opts.maxConcurrency, 3);
  assert.equal(opts.quiet, true);
  assert.ok(opts.explicit.has('maxConcurrency'));
  const defaults = parseCliArgs([]);
  assert.equal(defaults.maxConcurrency, undefined);
  assert.equal(defaults.quiet, false);
});

test('--max-concurrency caps in-flight external requests', async (t) => {
  const dir = await fixture(t, { 'index.md': SIX_URLS });
  const tracker = trackingFetch();
  const { code } = await run([dir, '--max-concurrency', '2'], { fetchImpl: tracker.fetchImpl });
  assert.equal(code, 0);
  assert.equal(tracker.calls, 6);
  assert.equal(tracker.peak, 2);
});

test('invalid --max-concurrency values exit 2 with stderr message', async () => {
  for (const value of ['0', '-1', '1.5', 'abc', '']) {
    const { code, out, err } = await run([`--max-concurrency=${value}`, '--offline']);
    assert.equal(code, 2, value);
    assert.equal(out, '');
    assert.match(err, /--max-concurrency/, value);
  }
});

test('config maxConcurrency is used; explicit flag overrides it', async (t) => {
  const dir = await fixture(t, { '.linkrotpatrol.json': JSON.stringify({ maxConcurrency: 1 }), 'index.md': SIX_URLS });
  const viaConfig = trackingFetch();
  assert.equal((await run([dir], { fetchImpl: viaConfig.fetchImpl })).code, 0);
  assert.equal(viaConfig.peak, 1);
  const viaFlag = trackingFetch();
  assert.equal((await run([dir, '--max-concurrency', '3'], { fetchImpl: viaFlag.fetchImpl })).code, 0);
  assert.equal(viaFlag.peak, 3);
});

test('parseCliArgs reads repeatable --accept-status and marks it explicit', () => {
  const opts = parseCliArgs(['--accept-status', '403', '--accept-status=999']);
  assert.deepEqual(opts.acceptStatus, [403, 999]);
  assert.ok(opts.explicit.has('acceptStatus'));
  assert.equal(parseCliArgs([]).acceptStatus, undefined);
  assert.match(USAGE, /--accept-status <code>/);
});

test('invalid --accept-status values exit 2 with stderr message', async () => {
  for (const value of ['abc', '42', '1000', '403.5', '']) {
    const { code, out, err } = await run([`--accept-status=${value}`, '--offline']);
    assert.equal(code, 2, value);
    assert.equal(out, '');
    assert.match(err, /invalid --accept-status/, value);
  }
});

test('--accept-status (or config acceptStatus) makes matching external statuses ok; the flag beats config', async (t) => {
  const dir = await fixture(t, {
    '.linkrotpatrol.json': JSON.stringify({ acceptStatus: [999] }),
    'index.md': '[a](https://bot.test/a)\n[b](https://li.test/b)\n',
  });
  const fetchImpl = async (url) => ({ status: url.includes('bot.test') ? 403 : 999, body: null });
  const viaConfig = await run([dir, '--format', 'json'], { fetchImpl });
  assert.equal(viaConfig.code, 1);
  const byTarget = (out) => Object.fromEntries(JSON.parse(out).findings.map((f) => [f.target, [f.status, f.reason]]));
  assert.deepEqual(byTarget(viaConfig.out), {
    'https://bot.test/a': ['broken', 'HTTP 403'], 'https://li.test/b': ['ok', 'accepted status 999'],
  });
  const viaFlag = await run([dir, '--format', 'json', '--accept-status', '403'], { fetchImpl });
  assert.equal(viaFlag.code, 1);
  assert.deepEqual(byTarget(viaFlag.out), {
    'https://bot.test/a': ['ok', 'accepted status 403'], 'https://li.test/b': ['broken', 'HTTP 999'],
  });
});

test('--check-fragments with --strict exits 1 on a missing external fragment', async (t) => {
  const dir = await fixture(t, { 'index.md': '[a](https://docs.test/page#gone)\n' });
  const fetchImpl = async (url, init) => (init.method === 'GET'
    ? new Response('<h2 id="here">Here</h2>', { status: 200, headers: { 'content-type': 'text/html' } })
    : new Response(null, { status: 200 }));
  const opts = parseCliArgs(['--check-fragments']);
  assert.equal(opts.checkFragments, true);
  assert.ok(opts.explicit.has('checkFragments'));
  assert.match(USAGE, /--check-fragments/);
  const without = await run([dir, '--strict', '--format', 'json'], { fetchImpl });
  assert.equal(without.code, 0);
  const strict = await run([dir, '--strict', '--check-fragments', '--format', 'json'], { fetchImpl });
  assert.equal(strict.code, 1);
  const [finding] = JSON.parse(strict.out).findings.filter((f) => f.target.startsWith('https:'));
  assert.equal(finding.status, 'warning');
  assert.equal(finding.reason, 'fragment "#gone" not found');
  assert.equal((await run([dir, '--check-fragments', '--format', 'json'], { fetchImpl })).code, 0);
});

test('--quiet writes nothing on a clean run', async (t) => {
  const dir = await fixture(t, { 'index.md': '[a](a.md)\n', 'a.md': '# A\n' });
  const { code, out, err } = await run([dir, '--offline', '--quiet']);
  assert.equal(code, 0);
  assert.equal(out, '');
  assert.equal(err, '');
});

test('--quiet still prints the normal report when links are broken', async (t) => {
  const dir = await fixture(t, { 'index.md': '[a](a.md)\n[gone](missing.md)\n', 'a.md': '' });
  const quiet = await run([dir, '--offline', '--quiet']);
  const normal = await run([dir, '--offline']);
  assert.equal(quiet.code, 1);
  assert.equal(quiet.out, normal.out);
  assert.match(quiet.out, /BROKEN {2}missing\.md/);
});

test('--quiet with warnings only: silent by default, reported with --strict', async (t) => {
  const dir = await fixture(t, { 'index.md': '# Home\n', 'page.html': HEAD(), 'favicon.ico': '' });
  const lax = await run([dir, '--offline', '--social', '--quiet']);
  assert.equal(lax.code, 0);
  assert.equal(lax.out, '');
  const strict = await run([dir, '--offline', '--social', '--quiet', '--strict']);
  assert.equal(strict.code, 1);
  assert.match(strict.out, /WARN {4}twitter:card/);
});

test('--help documents --max-concurrency and --quiet', async () => {
  const { out } = await run(['--help']);
  assert.ok(out.includes('--max-concurrency <n>'));
  assert.ok(out.includes('--quiet'));
});

test('parseCliArgs reads repeatable --public-dir and marks it explicit', () => {
  const opts = parseCliArgs(['--public-dir', 'public', '--public-dir=static']);
  assert.deepEqual(opts.publicDir, ['public', 'static']);
  assert.ok(opts.explicit.has('publicDir'));
  assert.equal(parseCliArgs([]).publicDir, undefined);
  assert.throws(() => parseCliArgs(['--public-dir', '']), UsageError);
  assert.throws(() => parseCliArgs(['--public-dir']), UsageError);
});

test('--public-dir (or config publicDir) resolves assets in local and social checks', async (t) => {
  const dir = await fixture(t, {
    'index.html': HEAD().replace('index.md', '/logo.svg'),
    'public/logo.svg': '<svg/>',
    'public/favicon.ico': 'ico',
    'public/card.png': 'png',
  });
  const base = [dir, '--offline', '--social', '--base-url', 'https://example.com/', '--format', 'json'];
  const without = await run(base);
  assert.equal(without.code, 1);
  assert.deepEqual(JSON.parse(without.out).findings.filter((f) => f.status === 'broken').map((f) => f.target),
    ['/favicon.ico', '/logo.svg', 'https://example.com/card.png', '/favicon.ico']);
  assert.equal((await run([...base, '--public-dir', 'public'])).code, 0);
  await writeFile(path.join(dir, '.linkrotpatrol.json'), JSON.stringify({ publicDir: 'public' }));
  assert.equal((await run(base)).code, 0);
  assert.equal((await run([...base, '--public-dir', 'elsewhere'])).code, 1, 'explicit flag overrides config');
  const { out } = await run(['--help']);
  assert.ok(out.includes('--public-dir <dir>'));
});
