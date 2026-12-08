import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  checkLocalLinks, countLines, documentKind, parseHtml, publicCandidates, resolveAgainstBase, resolvePublicDirs,
} from '../src/local-check.js';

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

test('undefined Markdown reference labels are broken findings, suppressible by ignore directives', async (t) => {
  const dir = await fixture(t, {
    'a.md': lines('# A', '', 'See [docs][missing-label].'),
    'b.md': lines('# B', '', '<!-- linkrot-ignore-next-line -->', 'See [docs][missing-label].'),
  });
  assert.deepEqual(await checkLocalLinks(dir), [{
    file: 'a.md', line: 3, target: '[missing-label]', status: 'broken',
    reason: 'undefined reference label "missing-label"',
  }]);
});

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
      '<a href="https://example.com">e</a> <a href="mailto:x@y.z">m</a> <a>no href</a>',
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
      '[assets](assets/#x) [code](src/app.js#main) [file-slash](guide.md/) [about](about)',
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
    [2, 'src/app.js#main', 'skipped', 'anchors are not verified in .js files'],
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

test('GitHub line fragments on source files are checked against the line count', async (t) => {
  const dir = await fixture(t, {
    'README.md': lines(
      '[a](a.js#L1) [b](a.js#L5) [c](a.js#L2-L4) [d](a.js#L3C2-L4C7)',
      '[e](a.js#L6) [f](a.js#L0) [g](a.js#L2-L9) [h](a.js#L4-L2) [i](a.js#foo)',
      '[j](b.py#L3) [k](b.py#L4) [l](empty.txt#L1) [m](doc.md#L1) [n](a.js#%4C2-%4C3) [o](a.js#L1x)',
      '[p](Makefile#L2) [q](Makefile#L3) [r](style.css#L1)',
    ),
    'a.js': '1\n2\n3\n4\n5\n',
    'b.py': 'x\ny\n\nz', // no trailing newline: 4 lines (blank line 3 counts)
    'empty.txt': '',
    'doc.md': '# Title\n',
    Makefile: 'all:\n\techo\n',
    'style.css': 'a{}',
  });
  const findings = await checkLocalLinks(dir);
  assert.deepEqual(findings.map((f) => [f.target, f.status, f.reason]), [
    ['a.js#L1', 'ok', null],
    ['a.js#L5', 'ok', null],
    ['a.js#L2-L4', 'ok', null],
    ['a.js#L3C2-L4C7', 'ok', null],
    ['a.js#L6', 'broken', 'line L6 out of range: a.js has 5 lines'],
    ['a.js#L0', 'broken', 'line L0 out of range: a.js has 5 lines'],
    ['a.js#L2-L9', 'broken', 'line L9 out of range: a.js has 5 lines'],
    ['a.js#L4-L2', 'broken', 'invalid line range #L4-L2'],
    ['a.js#foo', 'skipped', 'anchors are not verified in .js files'],
    ['b.py#L3', 'ok', null],
    ['b.py#L4', 'ok', null],
    ['empty.txt#L1', 'broken', 'line L1 out of range: empty.txt has 0 lines'],
    ['doc.md#L1', 'broken', 'anchor #L1 not found in doc.md'],
    ['a.js#%4C2-%4C3', 'ok', null],
    ['a.js#L1x', 'skipped', 'anchors are not verified in .js files'],
    ['Makefile#L2', 'ok', null],
    ['Makefile#L3', 'broken', 'line L3 out of range: Makefile has 2 lines'],
    ['style.css#L1', 'ok', null],
  ]);
});

test('countLines ignores one trailing newline and treats empty text as 0 lines', () => {
  assert.equal(countLines(''), 0);
  assert.equal(countLines('\n'), 1);
  assert.equal(countLines('a'), 1);
  assert.equal(countLines('a\n'), 1);
  assert.equal(countLines('a\nb'), 2);
  assert.equal(countLines('a\nb\n'), 2);
  assert.equal(countLines('a\r\nb\r\n'), 2);
  assert.equal(countLines('a\n\n'), 2);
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
  assert.deepEqual(parseHtml(''), { refs: [], ids: new Set(), base: null });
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

test('parseHtml returns the first <base href>, ignoring commented-out and href-less bases', () => {
  assert.equal(parseHtml('<head><base href="/docs/"></head><a href="x.html">').base, '/docs/');
  assert.deepEqual(parseHtml('<base href="/docs/"><a href="x.html">').refs.map((r) => r.target), ['x.html']);
  assert.equal(parseHtml('<!-- <base href="/old/"> --><a href="x">').base, null);
  assert.equal(parseHtml('<!-- <base href="/old/"> --><base target="_blank"><base href="/new/">').base, '/new/');
  assert.equal(parseHtml('<base href="/first/"><base href="/second/">').base, '/first/');
  assert.equal(parseHtml('<base href="/a&amp;b/">').base, '/a&b/');
  assert.equal(parseHtml('<script>var s = \'<base href="/js/">\';</script>').base, null);
});

test('<base href> starting with / resolves relative refs against the root', async (t) => {
  const page = lines(
    '<html><head><base href="/assets/"></head>',
    '<img src="logo.png"> <a href="#here">h</a> <a href="/root.html">r</a>',
    '<p id="here"></p>',
  );
  const withLogo = await fixture(t, { 'sub/page.html': page, 'assets/logo.png': 'png', 'root.html': '' });
  assert.deepEqual(brief(await checkLocalLinks(withLogo)), [
    ['sub/page.html', 2, 'logo.png', 'ok'],
    ['sub/page.html', 2, '#here', 'ok'],
    ['sub/page.html', 2, '/root.html', 'ok'],
  ]);

  const missing = await fixture(t, { 'sub/page.html': page, 'sub/logo.png': 'png', 'root.html': '' });
  const broken = (await checkLocalLinks(missing)).find((f) => f.target === 'logo.png');
  assert.equal(broken.status, 'broken');
  assert.equal(broken.reason, 'file not found: assets/logo.png');

  const noBase = await fixture(t, { 'sub/page.html': '<img src="logo.png">', 'assets/logo.png': 'png' });
  assert.deepEqual((await checkLocalLinks(noBase)).map((f) => [f.status, f.reason]),
    [['broken', 'file not found: sub/logo.png']]);
});

test('relative <base href> resolves against the document dir; #anchor stays on the current page', async (t) => {
  const dir = await fixture(t, {
    'docs/guide/page.html': lines(
      '<base href="../">',
      '<a href="other.html#sec">o</a> <a href="page.html">p</a> <a href="#anchor">a</a> <a href="#gone">g</a>',
      '<h2 id="anchor">A</h2>',
    ),
    'docs/other.html': '<h2 id="sec"></h2>',
    'docs/guide/other.html': '<h2 id="sec"></h2>',
  });
  const findings = await checkLocalLinks(dir);
  assert.deepEqual(brief(findings), [
    ['docs/guide/page.html', 2, 'other.html#sec', 'ok'],
    ['docs/guide/page.html', 2, 'page.html', 'broken'],
    ['docs/guide/page.html', 2, '#anchor', 'ok'],
    ['docs/guide/page.html', 2, '#gone', 'broken'],
  ]);
  assert.equal(findings[1].reason, 'file not found: docs/page.html');
  assert.equal(findings[3].reason, 'anchor #gone not found in docs/guide/page.html');
});

test('<base href> with a file name uses its directory; Markdown ignores <base>', async (t) => {
  const dir = await fixture(t, {
    'a/page.html': '<base href="/b/index.html?x=1"><img src="pic.png">',
    'b/pic.png': '',
    'notes.md': '<base href="/b/">\n![pic](pic.png) <img src="pic.png">\n',
    'pic.png': '',
  });
  assert.deepEqual(brief(await checkLocalLinks(dir)), [
    ['a/page.html', 1, 'pic.png', 'ok'],
    ['notes.md', 2, 'pic.png', 'ok'],
    ['notes.md', 2, 'pic.png', 'ok'],
  ]);
  const md = await fixture(t, { 'notes.md': '<base href="/b/">\n![pic](pic.png)\n', 'b/pic.png': '' });
  assert.deepEqual(brief(await checkLocalLinks(md)), [['notes.md', 2, 'pic.png', 'broken']]);
});

test('absolute http(s) <base href> makes relative refs external (no local findings)', async (t) => {
  const dir = await fixture(t, {
    'page.html': lines(
      '<base href="https://example.com/">',
      '<img src="missing.png"> <a href="/also-missing.html">x</a> <a href="#top">t</a> <a href="#nope">n</a>',
      '<a href="mailto:a@b.c">m</a>',
    ),
  });
  assert.deepEqual(brief(await checkLocalLinks(dir)), [
    ['page.html', 2, '#top', 'ok'],
    ['page.html', 2, '#nope', 'broken'],
  ]);
  assert.equal(resolveAgainstBase('img/a.png', 'https://example.com/docs/'), 'https://example.com/docs/img/a.png');
  assert.equal(resolveAgainstBase('/x', 'https://example.com/docs/'), 'https://example.com/x');
  for (const target of ['#a', '//cdn.example/x', 'mailto:a@b.c', 'data:x', 'https://other.example/']) {
    assert.equal(resolveAgainstBase(target, 'https://example.com/'), target);
  }
  assert.equal(resolveAgainstBase('a.png', '/local/'), 'a.png');
  assert.equal(resolveAgainstBase('a.png', null), 'a.png');
});

test('parseHtml extracts CSS url(...) and @import refs from <style> bodies and style attributes', () => {
  const { refs } = parseHtml(lines(
    '<html><head>',
    '<style>',
    '  @import "theme.css";',
    '  @import url(print.css) print;',
    '  body{background:url(\'img/bg.png\')}',
    '  /* url(missing.png) */ .a{background:url( "img/a.png" )}',
    '  .d{background:url(data:image/png;base64,AAAA)} .e{background:url()} .f{background:myurl(x.png)}',
    '</style>',
    '<STYLE media="print">.p { background: url(  img/p.png  ) }</STYLE>',
    '</head><body>',
    '<div style="background-image: url(img/x.png)"><span style=\'background:url("img/y.png"), url(&quot;img/z.png&quot;)\'></span></div>',
    '<!-- <div style="background:url(commented.png)"></div> -->',
    '<div style="color:red"></div><a href="b.html" style="background:url(c.png)">b</a>',
    '</body></html>',
  ));
  assert.deepEqual(refs, [
    { target: 'theme.css', line: 3, column: 3 },
    { target: 'print.css', line: 4, column: 11 },
    { target: 'img/bg.png', line: 5, column: 19 },
    { target: 'img/a.png', line: 6, column: 40 },
    { target: 'img/p.png', line: 9, column: 39 },
    { target: 'img/x.png', line: 11, column: 31 },
    { target: 'img/y.png', line: 11, column: 71 },
    { target: 'img/z.png', line: 11, column: 89 },
    { target: 'b.html', line: 13, column: 33 },
    { target: 'c.png', line: 13, column: 65 },
  ]);
});

test('CSS url(...) refs are checked: missing files are broken, data: and comments are skipped', async (t) => {
  const dir = await fixture(t, {
    'site/index.html': lines(
      '<style>body{background:url(\'img/bg.png\')}</style>',
      '<div style="background-image: url(img/x.png)"></div>',
      '<style>/* url(missing.png) */ .i{background:url(data:image/gif;base64,R0lGOD)}</style>',
      '<style>.w{background:url(https://example.com/w.png)} .r{background:url(/root.png)}</style>',
    ),
    'site/img/bg.png': '',
    'root.png': '',
  });
  const findings = await checkLocalLinks(dir);
  assert.deepEqual(brief(findings), [
    ['site/index.html', 1, 'img/bg.png', 'ok'],
    ['site/index.html', 2, 'img/x.png', 'broken'],
    ['site/index.html', 4, '/root.png', 'ok'],
  ]);
  assert.deepEqual(findings[1], {
    file: 'site/index.html', line: 2, target: 'img/x.png', status: 'broken', reason: 'file not found: site/img/x.png',
  });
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

test('documentKind recognizes .css stylesheets case-insensitively', () => {
  assert.equal(documentKind('a/B.CSS'), 'css');
  assert.equal(documentKind('main.css'), 'css');
  assert.equal(documentKind('main.scss'), null);
});

test('standalone .css stylesheets: url(...) and @import refs resolve against the stylesheet directory', async (t) => {
  const dir = await fixture(t, {
    'site/assets/main.css': lines(
      'body { background: url(../img/ok.png); }',
      '.hero { background-image: url("../img/missing.png"); }',
      "@import 'base.css';",
      '@import "gone.css";',
      '.i { background: url(data:image/png;base64,xx); }',
      '@font-face { src: url(https://cdn.example/x.woff2); }',
      '/* url(commented.png) */',
    ),
    'site/assets/base.css': '',
    'site/img/ok.png': '',
  });
  const findings = await checkLocalLinks(dir);
  assert.deepEqual(brief(findings), [
    ['site/assets/main.css', 1, '../img/ok.png', 'ok'],
    ['site/assets/main.css', 2, '../img/missing.png', 'broken'],
    ['site/assets/main.css', 3, 'base.css', 'ok'],
    ['site/assets/main.css', 4, 'gone.css', 'broken'],
  ]);
  assert.equal(findings[1].reason, 'file not found: site/img/missing.png');
  assert.equal(findings[3].reason, 'file not found: site/assets/gone.css');
});

test('standalone .css root-relative url() falls back to publicDir; fragments on .css targets are skipped', async (t) => {
  const dir = await fixture(t, {
    'src/app.css': '@font-face { src: url(/fonts/a.woff2); }\n@import "theme.css#x";',
    'src/theme.css': '',
    'public/fonts/a.woff2': '',
  });
  assert.deepEqual(brief(await checkLocalLinks(dir)), [
    ['src/app.css', 1, '/fonts/a.woff2', 'broken'],
    ['src/app.css', 2, 'theme.css#x', 'skipped'],
  ]);
  assert.deepEqual(brief(await checkLocalLinks(dir, { publicDir: 'public' })), [
    ['src/app.css', 1, '/fonts/a.woff2', 'ok'],
    ['src/app.css', 2, 'theme.css#x', 'skipped'],
  ]);
});

test('.css files under node_modules or --ignore paths are not scanned', async (t) => {
  const dir = await fixture(t, {
    'node_modules/pkg/dist/style.css': '.a { background: url(missing.png); }',
    'vendor/lib.css': '.b { background: url(missing.png); }',
    'site/main.css': '.c { background: url(gone.png); }',
  });
  assert.deepEqual(brief(await checkLocalLinks(dir, { ignore: ['node_modules', '.git', 'vendor/**'] })), [
    ['site/main.css', 1, 'gone.png', 'broken'],
  ]);
});

const caseHint = (reason, actual) => reason.includes(`did you mean ${actual}`) || reason.includes('case mismatch');
const findingFor = (findings, target) => findings.find((f) => f.target === target);

async function caseSensitiveFs(t) {
  const dir = await fixture(t, { probe: '' });
  return stat(path.join(dir, 'PROBE')).then(() => false, () => true);
}

test('local links differing only in letter case are broken with a hint, exact case stays ok', async (t) => {
  const dir = await fixture(t, {
    'README.md': lines(
      '[a](./Docs/Guide.md) [b](./docs/guide.md) [c](./docs/Guide) [d](./DOCS/)',
      '![logo](/Logo.svg)',
    ),
    'docs/guide.md': '# Guide\n',
    'docs/index.md': '# Docs\n',
    'public/logo.svg': '<svg/>',
  });
  const findings = await checkLocalLinks(dir, { extensions: ['.md'], publicDir: 'public' });
  const a = findingFor(findings, './Docs/Guide.md');
  assert.equal(a.status, 'broken');
  assert.ok(caseHint(a.reason, 'docs/guide.md'), a.reason);
  assert.deepEqual(findingFor(findings, './docs/guide.md'), {
    file: 'README.md', line: 1, target: './docs/guide.md', status: 'ok', reason: null,
  });
  const c = findingFor(findings, './docs/Guide');
  assert.equal(c.status, 'broken');
  assert.ok(caseHint(c.reason, 'docs/guide.md'), c.reason);
  const d = findingFor(findings, './DOCS/');
  assert.equal(d.status, 'broken');
  assert.ok(caseHint(d.reason, 'docs'), d.reason);
  const logo = findingFor(findings, '/Logo.svg');
  assert.equal(logo.status, 'broken');
  assert.ok(caseHint(logo.reason, 'public/logo.svg'), logo.reason);
  if (await caseSensitiveFs(t)) {
    assert.equal(a.reason, 'file not found: Docs/Guide.md (did you mean docs/guide.md?)');
    assert.equal(c.reason, 'file not found: docs/Guide (did you mean docs/guide.md?)');
    assert.equal(logo.reason, 'file not found: Logo.svg (did you mean public/logo.svg?)');
  } else {
    assert.equal(a.reason, 'case mismatch: link uses Docs/Guide.md but file is docs/guide.md');
    assert.equal(c.reason, 'case mismatch: link uses docs/Guide but file is docs/guide.md');
    assert.equal(logo.reason, 'case mismatch: link uses public/Logo.svg but file is public/logo.svg');
  }
});

test('ambiguous case-insensitive matches get no suggestion', async (t) => {
  if (!(await caseSensitiveFs(t))) return t.skip('filesystem is case-insensitive');
  const dir = await fixture(t, {
    'README.md': '[x](./docs/guide.md) [y](./docs/Missing.md)',
    'docs/Guide.md': '', 'docs/GUIDE.md': '',
  });
  assert.deepEqual((await checkLocalLinks(dir)).map((f) => f.reason), [
    'file not found: docs/guide.md',
    'file not found: docs/Missing.md',
  ]);
});

test('directory listings are read at most once per directory across many links', async (t) => {
  const files = { 'docs/guide.md': '# Guide\n', 'docs/sub/page.md': '# Page\n' };
  for (let i = 0; i < 5; i++) {
    files[`docs/sub/p${i}.md`] = '[g](../guide.md) [G](../Guide.md) [p](./page.md) [P](./PAGE.md) [n](./nope.md)';
  }
  const dir = await fixture(t, files);
  const calls = new Map();
  const counting = (d) => { calls.set(d, (calls.get(d) ?? 0) + 1); return readdir(d); };
  const findings = await checkLocalLinks(dir, { _readdir: counting });
  assert.equal(findings.filter((f) => f.status === 'broken').length, 15);
  assert.ok(calls.size >= 3, [...calls.keys()].join(', '));
  for (const [d, n] of calls) assert.equal(n, 1, `${d} read ${n} times`);
});
