import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { auditSocialCardHtml, auditSocialCards } from '../src/social-card.js';

const lines = (...l) => l.join('\n');
const brief = (findings) => findings.map((f) => [f.line, f.target, f.status]);

const GOOD_HEAD = lines(
  '<!doctype html>',
  '<html><head>',
  '<meta property="og:title" content="Linkrot Patrol">',
  '<meta property="og:description" content="Find broken links &amp; cards.">',
  '<meta property="og:image" content="https://example.com/img/card.png">',
  '<meta property="og:url" content="https://example.com/">',
  '<meta name="twitter:card" content="summary_large_image">',
  '<meta name="twitter:image" content="https://example.com/img/card.png">',
  '<link rel="canonical" href="https://example.com/">',
  '<link rel="shortcut icon" href="/favicon.ico">',
  '</head><body></body></html>',
);

async function fixture(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'linkrot-social-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return dir;
}

test('a complete page produces no findings', () => {
  assert.deepEqual(auditSocialCardHtml(GOOD_HEAD, { file: 'index.html' }), []);
});

test('missing required Open Graph tags are broken; missing twitter:card and icon warn', () => {
  const html = lines('<html>', '<head>', '<title>x</title>', '</head></html>');
  assert.deepEqual(auditSocialCardHtml(html, { file: 'a.html' }), [
    { file: 'a.html', line: 2, target: 'og:title', status: 'broken', reason: 'missing required og:title meta tag' },
    { file: 'a.html', line: 2, target: 'og:description', status: 'broken', reason: 'missing required og:description meta tag' },
    { file: 'a.html', line: 2, target: 'og:image', status: 'broken', reason: 'missing required og:image meta tag' },
    { file: 'a.html', line: 2, target: 'twitter:card', status: 'warning', reason: 'missing twitter:card meta tag' },
    { file: 'a.html', line: 2, target: 'link[rel=icon]', status: 'warning', reason: 'missing <link rel="icon"> favicon' },
  ]);
  assert.equal(auditSocialCardHtml('')[0].file, null);
  assert.equal(auditSocialCardHtml('')[0].line, 1);
});

test('empty content, relative images, and relative og:url/canonical', () => {
  const html = lines(
    '<head>',
    '<meta property="og:title" content="  ">',
    "<meta property='og:description' content=''>",
    '<meta property="og:image" content="/img/card.png">',
    '<meta name="twitter:image" content="//cdn.example.com/card.png">',
    '<meta property="og:url" content="/about/">',
    '<link rel="canonical" href="about.html">',
    '<meta name="twitter:card" content="summary">',
    '<link rel="icon" href="">',
    '</head>',
  );
  const findings = auditSocialCardHtml(html);
  assert.deepEqual(brief(findings), [
    [2, 'og:title', 'broken'],
    [3, 'og:description', 'broken'],
    [4, '/img/card.png', 'broken'],
    [5, '//cdn.example.com/card.png', 'broken'],
    [6, '/about/', 'warning'],
    [7, 'about.html', 'warning'],
    [9, 'link[rel=icon]', 'broken'],
  ]);
  assert.equal(findings[2].reason, 'og:image must be an absolute http(s):// URL');
  assert.equal(findings[3].reason, 'twitter:image must be an absolute http(s):// URL');
});

test('overly long titles and descriptions warn; limits are configurable', () => {
  const html = GOOD_HEAD
    .replace('content="Linkrot Patrol"', `content="${'T'.repeat(71)}"`)
    .replace('content="Find broken links &amp; cards."', `content="${'é'.repeat(201)}"`);
  assert.deepEqual(auditSocialCardHtml(html).map((f) => [f.line, f.target, f.status, f.reason]), [
    [3, 'og:title', 'warning', 'og:title is 71 characters (max 70)'],
    [4, 'og:description', 'warning', 'og:description is 201 characters (max 200)'],
  ]);
  assert.deepEqual(auditSocialCardHtml(html, { maxTitleLength: 100, maxDescriptionLength: 300 }), []);
  assert.deepEqual(brief(auditSocialCardHtml(GOOD_HEAD, { maxTitleLength: 5 })), [[3, 'og:title', 'warning']]);
});

test('commented-out and script-embedded tags are ignored; first occurrence wins', () => {
  const html = GOOD_HEAD
    .replace('<meta name="twitter:card" content="summary_large_image">', '<!-- <meta name="twitter:card" content="summary"> -->')
    .replace('</head>', '<script>document.write(\'<link rel="icon" href="x.ico">\')</script><meta property="og:image" content="rel.png"></head>');
  assert.deepEqual(brief(auditSocialCardHtml(html)), [[2, 'twitter:card', 'warning']]);
});

test('baseUrl + rootDir verify local og:image and favicon files', async (t) => {
  const dir = await fixture(t, { 'img/card.png': '', 'blog/icon.png': '' });
  const html = lines(
    '<head>',
    '<meta property="og:title" content="t"><meta property="og:description" content="d">',
    '<meta property="og:image" content="https://example.com/site/img/missing%20card.png">',
    '<meta name="twitter:card" content="summary">',
    '<link rel="icon" href="icon.png"><link rel="icon" href="/site/favicon.ico">',
    '<link rel="apple-touch-icon" href="nope.png"><link rel="icon" href="https://cdn.other.com/x.ico">',
    '</head>',
  );
  const opts = { file: 'blog/post.html', baseUrl: 'https://example.com/site', rootDir: dir };
  assert.deepEqual(auditSocialCardHtml(html, opts).map((f) => [f.line, f.target, f.status, f.reason]), [
    [3, 'https://example.com/site/img/missing%20card.png', 'broken', 'og:image file not found: img/missing card.png'],
    [5, '/site/favicon.ico', 'broken', 'icon file not found: favicon.ico'],
  ]);
  const ok = html.replace('missing%20card.png', 'card.png').replace('/site/favicon.ico', 'icon.png');
  assert.deepEqual(auditSocialCardHtml(ok, opts), []);
  assert.deepEqual(auditSocialCardHtml(html, { file: 'blog/post.html' }), [], 'no disk checks without baseUrl/rootDir');
});

test('auditSocialCards walks HTML files, skipping node_modules and .git', async (t) => {
  const dir = await fixture(t, {
    'index.html': GOOD_HEAD,
    'docs/page.htm': '<head><meta property="og:title" content="x"></head>',
    'README.md': '# not html',
    'node_modules/pkg/index.html': '<p>skip</p>',
    '.git/x.html': '<p>skip</p>',
  });
  const findings = await auditSocialCards(dir);
  assert.deepEqual(findings.map((f) => [f.file, f.target, f.status]), [
    ['docs/page.htm', 'og:description', 'broken'],
    ['docs/page.htm', 'og:image', 'broken'],
    ['docs/page.htm', 'twitter:card', 'warning'],
    ['docs/page.htm', 'link[rel=icon]', 'warning'],
  ]);

  const withDisk = await auditSocialCards(dir, { baseUrl: 'https://example.com/' });
  assert.deepEqual(withDisk.filter((f) => f.file === 'index.html').map((f) => [f.line, f.reason]), [
    [5, 'og:image file not found: img/card.png'],
    [10, 'icon file not found: favicon.ico'],
  ]);
  assert.equal((await auditSocialCards(dir, { ignore: [] })).filter((f) => f.file.startsWith('node_modules/')).length, 5);
});

test('publicDir resolves og:image and favicon assets from public directories', async (t) => {
  const dir = await fixture(t, {
    'index.html': GOOD_HEAD,
    'public/img/card.png': 'png',
    'assets/favicon.ico': 'ico',
    'web/secret.png': 'outside web/public',
  });
  const opts = { baseUrl: 'https://example.com/' };
  assert.equal((await auditSocialCards(dir, opts)).length, 2);
  assert.deepEqual(await auditSocialCards(dir, { ...opts, publicDir: ['public', 'assets'] }), []);
  assert.deepEqual((await auditSocialCards(dir, { ...opts, publicDir: 'public' })).map((f) => f.reason),
    ['icon file not found: favicon.ico']);

  // Relative hrefs on nested pages fall back to the href as written ('./' stripped).
  const icon = (href) => lines('<head>', `<link rel="icon" href="${href}">`, '</head>');
  const pageOpts = { file: 'blog/post.html', baseUrl: 'https://example.com/', rootDir: dir, publicDir: 'public' };
  const onIconLine = (findings) => findings.filter((f) => f.line === 2).map((f) => f.reason);
  assert.deepEqual(onIconLine(auditSocialCardHtml(icon('./img/card.png'), pageOpts)), []);
  // `..` may not escape the public directory (web/secret.png sits beside web/public).
  assert.deepEqual(onIconLine(auditSocialCardHtml(icon('../secret.png'), { ...pageOpts, file: 'post.html', publicDir: 'web/public' })),
    ['icon file not found: secret.png']);
});
