import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli.js';
import { createIgnoreMatcher, globToRegExp, toPosixRelative } from '../src/ignore.js';
import { checkLocalLinks } from '../src/local-check.js';
import { auditSocialCards } from '../src/social-card.js';

async function fixture(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'linkrot-ignore-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return dir;
}

const check = (patterns, cases) => {
  const isIgnored = createIgnoreMatcher(patterns);
  for (const [rel, expected] of cases) assert.equal(isIgnored(rel), expected, `${patterns} vs ${rel}`);
};

test('basename entries match at any depth (backwards compatible)', () => {
  check(['node_modules', '.git', 'dist'], [
    ['node_modules', true], ['pkg/node_modules', true], ['a/b/.git', true], ['dist', true],
    ['web/dist', true], ['distro', false], ['my-dist', false], ['index.html', false], ['dist.md', false],
  ]);
  check(['index.html'], [['index.html', true], ['apps/story/index.html', true], ['index.htm', false]]);
  check([], [['node_modules', false], ['a/b.md', false]]);
});

test('basename entries are literal, not regexes', () => {
  check(['a.b', 'x+y', '(z)'], [['a.b', true], ['axb', false], ['x+y', true], ['xxy', false], ['(z)', true]]);
});

test('exact relative paths only match that path', () => {
  check(['apps/story/index.html'], [
    ['apps/story/index.html', true], ['index.html', false], ['apps/other/index.html', false],
    ['x/apps/story/index.html', false], ['apps/story', false], ['apps/story/index.html.bak', false],
  ]);
  check(['docs/drafts'], [['docs/drafts', true], ['drafts', false], ['other/docs/drafts', false]]);
});

test('path patterns are normalized (./, leading /, trailing /, backslashes)', () => {
  for (const p of ['./apps/story/index.html', '/apps/story/index.html', 'apps\\story\\index.html']) {
    check([p], [['apps/story/index.html', true], ['index.html', false]]);
  }
  check(['docs/drafts/'], [['docs/drafts', true], ['drafts', false]]);
  check(['vendor/'], [['vendor', true], ['lib/vendor', true]]);
  check(['', '  ', '.', './', 42, null], [['a.md', false], ['.', false]]);
  check(['apps/x.md'], [['apps\\x.md', true], ['./apps/x.md', true]]);
});

test('* and ? stay within a single path segment', () => {
  check(['examples/01-*/index.md'], [
    ['examples/01-intro/index.md', true], ['examples/01-/index.md', true],
    ['examples/02-intro/index.md', false], ['examples/01-a/b/index.md', false],
  ]);
  check(['docs/*.md'], [['docs/a.md', true], ['docs/sub/a.md', false], ['a.md', false]]);
  check(['docs/v?.md'], [['docs/v1.md', true], ['docs/v10.md', false], ['docs/v/.md', false]]);
});

test('basename globs without a slash match names at any depth', () => {
  check(['*.draft.md'], [['a.draft.md', true], ['docs/b.draft.md', true], ['docs/b.md', false]]);
  check(['tmp?'], [['tmp1', true], ['a/tmpX', true], ['tmp', false], ['tmp12', false]]);
});

test('** matches zero or more segments', () => {
  check(['docs/**/*.draft.md'], [
    ['docs/a.draft.md', true], ['docs/x/a.draft.md', true], ['docs/x/y/z/a.draft.md', true],
    ['docs/a.md', false], ['other/a.draft.md', false], ['docs', false],
  ]);
  check(['**/fixtures'], [['fixtures', true], ['a/fixtures', true], ['a/b/fixtures', true], ['a/fixtures2', false]]);
  check(['a/**/b'], [['a/b', true], ['a/x/b', true], ['a/x/y/b', true], ['ab', false], ['a/b/c', false]]);
});

test('trailing /** matches the directory itself so walkers can prune it', () => {
  check(['examples/01-*/**'], [
    ['examples/01-intro', true], ['examples/01-intro/index.html', true], ['examples/01-intro/a/b.md', true],
    ['examples', false], ['examples/02-intro', false], ['examples/02-intro/index.html', false],
  ]);
  check(['build/**'], [['build', true], ['build/x.html', true], ['builder', false], ['src/build', false]]);
});

test('globToRegExp escapes regex metacharacters and anchors', () => {
  assert.equal(globToRegExp('a.b/c+d').test('a.b/c+d'), true);
  assert.equal(globToRegExp('a.b/c+d').test('axb/cd'), false);
  assert.equal(globToRegExp('docs/*').test('x/docs/a'), false);
  assert.equal(globToRegExp('[ab]').test('[ab]'), true);
  assert.equal(globToRegExp('[ab]').test('a'), false);
});

test('toPosixRelative joins with /', () => {
  assert.equal(toPosixRelative('/r', path.join('/r', 'a', 'b.md')), 'a/b.md');
});

const SITE = {
  'index.md': '# ok\n',
  'apps/story/index.html': '<a href="missing-story.html">x</a>',
  'apps/other/index.html': '<a href="missing-other.html">x</a>',
  'examples/01-intro/a.md': '[x](gone.md)\n',
  'examples/02-next/a.md': '[x](gone.md)\n',
  'docs/guide.md': '[x](gone.md)\n',
  'docs/deep/note.draft.md': '[x](gone.md)\n',
};
const brokenFiles = (findings) => [...new Set(findings.filter((f) => f.status === 'broken').map((f) => f.file))].sort();

test('checkLocalLinks honors basename, path, and glob ignores', async (t) => {
  const dir = await fixture(t, SITE);
  assert.deepEqual(brokenFiles(await checkLocalLinks(dir, { ignore: [] })), [
    'apps/other/index.html', 'apps/story/index.html', 'docs/deep/note.draft.md', 'docs/guide.md',
    'examples/01-intro/a.md', 'examples/02-next/a.md',
  ]);
  const findings = await checkLocalLinks(dir, {
    ignore: ['apps/story/index.html', 'examples/01-*/**', 'docs/**/*.draft.md'],
  });
  assert.deepEqual(brokenFiles(findings), ['apps/other/index.html', 'docs/guide.md', 'examples/02-next/a.md']);
  assert.deepEqual(brokenFiles(await checkLocalLinks(dir, { ignore: ['index.html', 'docs'] })),
    ['examples/01-intro/a.md', 'examples/02-next/a.md']);
});

test('auditSocialCards honors path ignores', async (t) => {
  const dir = await fixture(t, SITE);
  const files = async (ignore) => [...new Set((await auditSocialCards(dir, { ignore })).map((f) => f.file))].sort();
  assert.deepEqual(await files([]), ['apps/other/index.html', 'apps/story/index.html']);
  assert.deepEqual(await files(['apps/story/index.html']), ['apps/other/index.html']);
  assert.deepEqual(await files(['apps/*/index.html']), []);
});

test('CLI --ignore accepts path globs for local and external link collection', async (t) => {
  const dir = await fixture(t, {
    'index.md': '# ok\n',
    'apps/story/index.html': '<a href="nope.html">x</a><a href="https://ext.test/story">e</a>',
    'apps/other/index.html': '<a href="https://ext.test/other">e</a>',
  });
  const requested = [];
  const fetchImpl = async (url) => { requested.push(String(url)); return new Response('', { status: 200 }); };
  const sink = () => ({ text: '', write(s) { this.text += s; return true; } });
  const run = (argv) => runCli(argv, { stdout: sink(), stderr: sink(), fetchImpl });
  assert.equal(await run([dir, '--offline']), 1);
  assert.equal(await run([dir, '--offline', '--ignore', 'apps/story/index.html']), 0);
  assert.equal(await run([dir, '--ignore', 'apps/story/**']), 0);
  assert.equal(requested.some((u) => u.includes('/story')), false);
  assert.equal(requested.some((u) => u.includes('/other')), true);
});
