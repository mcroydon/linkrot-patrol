import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkLocalLinks, documentKind, parseHtml, publicCandidates, resolvePublicDirs } from '../src/local-check.js';

const lines = (...l) => l.join('\n');
const brief = (findings) => findings.map((f) => [f.file, f.line, f.target, f.status]);

async function fixture(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'linkrot-local-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return dir;
}

test('relative file paths and images resolve against the source directory', async (t) => {
  const dir = await fixture(t, {
    'README.md': lines(
      '# Project',
      'See [guide](docs/guide.md) and [missing](./missing.md).',
      '![logo](img/logo.png) ![gone](img/gone.png)',
      '[site](https://example.com) <mailto:a@b.c> [proto](//cdn.example/x.js)',
      '[spaced](my%20notes.md) [query](docs/guide.md?plain=1)',
    ),
    'my notes.md': '# Notes\n',
    'docs/guide.md': 'Back to [readme](../README.md) and [sibling](./nope.md).\n',
    'img/logo.png': 'png',
  });
  assert.deepEqual(await checkLocalLinks(dir), [
    { file: 'README.md', line: 2, target: 'docs/guide.md', status: 'ok', reason: null },
    { file: 'README.md', line: 2, target: './missing.md', status: 'broken', reason: 'file not found: missing.md' },
    { file: 'README.md', line: 3, target: 'img/logo.png', status: 'ok', reason: null },
    { file: 'README.md', line: 3, target: 'img/gone.png', status: 'broken', reason: 'file not found: img/gone.png' },
    { file: 'README.md', line: 5, target: 'my%20notes.md', status: 'ok', reason: null },
    { file: 'README.md', line: 5, target: 'docs/guide.md?plain=1', status: 'ok', reason: null },
    { file: 'docs/guide.md', line: 1, target: '../README.md', status: 'ok', reason: null },
    { file: 'docs/guide.md', line: 1, target: './nope.md', status: 'broken', reason: 'file not found: docs/nope.md' },
  ]);
});

test('intra-file and cross-file Markdown anchors use heading slugs and HTML ids', async (t) => {
  const dir = await fixture(t, {
    'README.md': lines(
      '# Install',
      '## Install',
      '## Café Setup',
      '<a id="custom-spot"></a>',
      '```',
      '# Hidden',
      '<a id="fenced"></a>',
      '```',
      'Use `<a id="spanned">` here.',
      '[a](#install) [b](#install-1) [c](#caf%C3%A9-setup) [d](#café-setup) [e](#custom-spot)',
      '[f](#hidden) [g](#fenced) [h](#spanned) [i](#) [j](#Install)',
      '[k](guide.md#usage) [l](guide.md#nope) [m](guide.md)',
    ),
    'guide.md': '# Usage\n\nText\n',
  });
  const findings = await checkLocalLinks(dir);
  assert.deepEqual(findings.map((f) => [f.line, f.target, f.status]), [
    [10, '#install', 'ok'],
    [10, '#install-1', 'ok'],
    [10, '#caf%C3%A9-setup', 'ok'],
    [10, '#café-setup', 'ok'],
    [10, '#custom-spot', 'ok'],
    [11, '#hidden', 'broken'],
    [11, '#fenced', 'broken'],
    [11, '#spanned', 'broken'],
    [11, '#', 'ok'],
    [11, '#Install', 'broken'],
    [12, 'guide.md#usage', 'ok'],
    [12, 'guide.md#nope', 'broken'],
    [12, 'guide.md', 'ok'],
  ]);
  assert.equal(findings.find((f) => f.target === '#hidden').reason, 'anchor #hidden not found in README.md');
  assert.equal(findings.find((f) => f.target === 'guide.md#nope').reason, 'anchor #nope not found in guide.md');
});

test('HTML files: href/src/srcset, ids, comments, scripts, entities, root-absolute paths', async (t) => {
  const dir = await fixture(t, {
    'site/index.html': lines(
      '<!doctype html>',
      '<html><head><link rel="stylesheet" href="/assets/app.css"><script src="js/app.js">var x = \'<a href="nope.html">\';</script></head>',
      '<body id="top-of-page">',
      '<!-- <a href="commented.html">x</a> -->',
      '<h2 id="intro">Intro</h2><a name="legacy"></a>',
      '<a href="#intro">i</a> <a href=\'#legacy\'>l</a> <a href=#missing>m</a> <a href="#top">t</a>',
      '<img',
      '  alt="x"',
      '  src="img/a.png" srcset="img/a.png 1x, img/a@2x.png 2x">',
      '<a href="about.html?x=1&amp;y=2#team">a</a> <a href="../docs/page.md#usage">p</a> <a href="../docs/page.md#Usage">p</a>',
      '<a href="https://example.com">e</a> <a href="mailto:x@y.z">m</a> <a>no href</a> <base href="/other/">',
      '</body></html>',
    ),
    'site/about.html': '<section id="team"></section>',
    'site/js/app.js': '',
    'site/img/a.png': '',
    'docs/page.md': '# Usage\n',
    'assets/app.css': '',
  });
  const findings = await checkLocalLinks(dir);
  assert.deepEqual(brief(findings), [
    ['site/index.html', 2, '/assets/app.css', 'ok'],
    ['site/index.html', 2, 'js/app.js', 'ok'],
    ['site/index.html', 6, '#intro', 'ok'],
    ['site/index.html', 6, '#legacy', 'ok'],
    ['site/index.html', 6, '#missing', 'broken'],
    ['site/index.html', 6, '#top', 'ok'],
    ['site/index.html', 9, 'img/a.png', 'ok'],
    ['site/index.html', 9, 'img/a.png', 'ok'],
    ['site/index.html', 9, 'img/a@2x.png', 'broken'],
    ['site/index.html', 10, 'about.html?x=1&y=2#team', 'ok'],
    ['site/index.html', 10, '../docs/page.md#usage', 'ok'],
    ['site/index.html', 10, '../docs/page.md#Usage', 'broken'],
  ]);
  assert.deepEqual(findings.filter((f) => f.status === 'broken').map((f) => f.reason), [
    'anchor #missing not found in site/index.html',
    'file not found: site/img/a@2x.png',
    'anchor #Usage not found in docs/page.md',
  ]);
});

test('directories, trailing slashes, non-document anchors, query-only links, and ignore list', async (t) => {
  const dir = await fixture(t, {
    'README.md': lines(
      '[docs](docs/) [docsnoslash](docs) [anchor](docs/#welcome) [bad](docs/#nope)',
      '[assets](assets/#x) [code](src/app.js#L10) [file-slash](guide.md/) [about](about)',
      '[q](?tab=1) [abs](/guide.md) [mods](node_modules/pkg/README.md)',
    ),
    'docs/README.md': '# Welcome\n',
    'assets/logo.svg': '',
    'src/app.js': '',
    'guide.md': '# Guide\n',
    'about.html': '<p>About</p>',
    'node_modules/pkg/README.md': '[broken](nowhere.md)\n',
  });
  const findings = await checkLocalLinks(dir);
  assert.deepEqual(findings.map((f) => [f.line, f.target, f.status, f.reason]), [
    [1, 'docs/', 'ok', null],
    [1, 'docs', 'ok', null],
    [1, 'docs/#welcome', 'ok', null],
    [1, 'docs/#nope', 'broken', 'anchor #nope not found in docs/README.md'],
    [2, 'assets/#x', 'skipped', 'cannot verify anchor in a directory without an index document'],
    [2, 'src/app.js#L10', 'skipped', 'anchors are not verified in .js files'],
    [2, 'guide.md/', 'broken', 'file not found: guide.md'],
    [2, 'about', 'broken', 'file not found: about'],
    [3, '/guide.md', 'ok', null],
    [3, 'node_modules/pkg/README.md', 'ok', null],
  ]);
  assert.ok(findings.every((f) => f.file === 'README.md'), 'node_modules is not scanned by default');

  const withExt = await checkLocalLinks(dir, { extensions: ['.html'] });
  assert.equal(withExt.find((f) => f.target === 'about').status, 'ok');

  const noIgnore = await checkLocalLinks(dir, { ignore: [] });
  assert.deepEqual(noIgnore.filter((f) => f.file !== 'README.md'), [
    { file: 'node_modules/pkg/README.md', line: 1, target: 'nowhere.md', status: 'broken', reason: 'file not found: node_modules/pkg/nowhere.md' },
  ]);
});

test('raw HTML in Markdown is checked with correct line numbers (CRLF, BOM)', async (t) => {
  const dir = await fixture(t, {
    'doc.md': '﻿Intro\r\n\r\n<img src="pic.png"> and [x](#pic)\r\n<p id="pic"></p>\r\n',
  });
  assert.deepEqual(brief(await checkLocalLinks(dir)), [
    ['doc.md', 3, 'pic.png', 'broken'],
    ['doc.md', 3, '#pic', 'ok'],
  ]);
});

test('parseHtml and documentKind helpers', () => {
  const { refs, ids } = parseHtml('<a id="a" href="x.html">\n<img src = "y.png" data-src="z.png"><A NAME="b"></A><div name="c"></div>');
  assert.deepEqual(refs, [
    { target: 'x.html', line: 1, column: 11 },
    { target: 'y.png', line: 2, column: 6 },
  ]);
  assert.deepEqual([...ids], ['a', 'b']);
  assert.deepEqual(parseHtml(''), { refs: [], ids: new Set() });
  assert.deepEqual(['a.md', 'B.MARKDOWN', 'c.html', 'd.HTM', 'e.txt', 'f'].map(documentKind),
    ['markdown', 'markdown', 'html', 'html', null, null]);
});

test('publicDir resolves missing local assets from public directories', async (t) => {
  const dir = await fixture(t, {
    'index.html': lines(
      '<link rel="icon" href="/favicon.svg">',
      '<img src="./logo.png"> <img src="/missing.png">',
      '<a href="../linkrot-escape-check.txt">x</a> <a href="/robots.txt">r</a>',
    ),
    'src/page.md': '![logo](./logo.png) [about](/about/) [direct](../index.html#top)\n',
    'public/favicon.svg': '<svg/>',
    'public/logo.png': 'png',
    'public/about/index.html': '<p>about</p>',
    'static/robots.txt': 'User-agent: *',
    'linkrot-escape-check.txt': 'outside public',
  });
  const status = (findings) => findings.map((f) => `${f.file}:${f.line} ${f.target} ${f.status}`);
  assert.deepEqual(status(await checkLocalLinks(dir, { publicDir: ['public', 'static'] })), [
    'index.html:1 /favicon.svg ok',
    'index.html:2 ./logo.png ok',
    'index.html:2 /missing.png broken',
    'index.html:3 ../linkrot-escape-check.txt broken',
    'index.html:3 /robots.txt ok',
    'src/page.md:1 ./logo.png ok',
    'src/page.md:1 /about/ ok',
    'src/page.md:1 ../index.html#top ok',
  ]);
  const single = await checkLocalLinks(dir, { publicDir: 'public' });
  assert.equal(single.find((f) => f.target === '/robots.txt').status, 'broken');
  assert.equal(single.find((f) => f.target === '/favicon.svg').status, 'ok');
  const none = await checkLocalLinks(dir);
  assert.deepEqual(none.filter((f) => f.status === 'broken').map((f) => f.target),
    ['/favicon.svg', './logo.png', '/missing.png', '../linkrot-escape-check.txt', '/robots.txt', './logo.png', '/about/']);
  assert.equal(none.find((f) => f.target === '/missing.png').reason, 'file not found: missing.png');
});

test('publicCandidates strips ./ and / and refuses to escape the public directory', () => {
  const pub = path.resolve('/site/public');
  assert.deepEqual(publicCandidates([pub], './img/a.png'), [path.join(pub, 'img/a.png')]);
  assert.deepEqual(publicCandidates([pub], '/favicon.svg'), [path.join(pub, 'favicon.svg')]);
  assert.deepEqual(publicCandidates([pub], '..notes.txt'), [path.join(pub, '..notes.txt')]);
  for (const target of ['../secret', 'a/../../secret', '/', './', '']) {
    assert.deepEqual(publicCandidates([pub], target), [], target);
  }
  assert.deepEqual(resolvePublicDirs('/site', undefined), []);
  assert.deepEqual(resolvePublicDirs(path.resolve('/site'), ['public', '', 'static']),
    [pub, path.resolve('/site/static')]);
});
