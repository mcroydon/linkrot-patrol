import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { auditSitemap, parseSitemapXml } from '../src/sitemap.js';

const lines = (...l) => l.join('\n');
const urlset = (...locs) => lines(
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ...locs.map((loc) => `<url><loc>${loc}</loc></url>`),
  '</urlset>',
);

async function fixture(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'linkrot-sitemap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return dir;
}

test('parseSitemapXml reads <urlset> locs with comments, entities, CDATA, and line numbers', () => {
  const xml = lines(
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!-- <loc>https://hidden.example/</loc>',
    '-->',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">',
    '  <url><loc>https://ex.com/a?x=1&amp;y=2</loc></url>',
    '  <url>',
    '    <loc>',
    '      https://ex.com/&lt;b&gt;/&quot;c&quot;/&apos;d&apos;/&amp;lt;',
    '    </loc>',
    '    <image:image><image:loc>https://ex.com/i.png</image:loc></image:image>',
    '  </url>',
    '  <url><loc><![CDATA[https://ex.com/c?a=1&amp;b]]></loc></url>',
    '</urlset>',
  );
  assert.deepEqual(parseSitemapXml(xml), {
    kind: 'urlset',
    urls: [
      { loc: 'https://ex.com/a?x=1&y=2', line: 5 },
      { loc: 'https://ex.com/<b>/"c"/\'d\'/&lt;', line: 7 },
      { loc: 'https://ex.com/c?a=1&amp;b', line: 12 },
    ],
  });
});

test('parseSitemapXml handles <sitemapindex>, unknown roots, and empty input', () => {
  assert.deepEqual(
    parseSitemapXml('<sitemapindex>\n<sitemap><loc>https://ex.com/s1.xml</loc></sitemap>\r\n<sitemap><loc>https://ex.com/s2.xml</loc></sitemap></sitemapindex>'),
    { kind: 'sitemapindex', urls: [{ loc: 'https://ex.com/s1.xml', line: 2 }, { loc: 'https://ex.com/s2.xml', line: 3 }] },
  );
  assert.deepEqual(parseSitemapXml('<rss><loc>https://ex.com/</loc></rss>'), { kind: null, urls: [{ loc: 'https://ex.com/', line: 1 }] });
  assert.deepEqual(parseSitemapXml('<!-- <urlset> -->'), { kind: null, urls: [] });
  assert.deepEqual(parseSitemapXml(''), { kind: null, urls: [] });
  assert.deepEqual(parseSitemapXml(undefined), { kind: null, urls: [] });
});

test('auditSitemap returns [] when sitemap.xml is absent', async (t) => {
  const dir = await fixture(t, { 'index.html': '' });
  assert.deepEqual(await auditSitemap(dir), []);
  assert.deepEqual(await auditSitemap(dir, { baseUrl: 'https://ex.com/' }), []);
});

test('auditSitemap flags invalid and duplicate locs, and maps baseUrl to local pages', async (t) => {
  const dir = await fixture(t, {
    'sitemap.xml': urlset(
      'https://ex.com/', // 3
      'https://ex.com/about', // 4
      'https://ex.com/blog/', // 5
      'https://ex.com/blog', // 6
      'https://ex.com/feed.xml', // 7
      'https://ex.com/missing', // 8
      'https://ex.com/about', // 9
      'ftp://ex.com/file', // 10
      '/relative/path', // 11
      '', // 12
      'https://other.com/x', // 13
      'https://ex.com/caf%C3%A9?ref=1#top', // 14
      'http://ex.com/about', // 15
      'https://ex.com/gone/', // 16
      'https://ex.com/a%2F..%2F..%2Fsecret', // 17
      'https://bad host/', // 18
    ),
    'index.html': '',
    'about.html': '',
    'blog/index.html': '',
    'feed.xml': '',
    'café.html': '',
  });

  const invalid = [
    { file: 'sitemap.xml', line: 9, target: 'https://ex.com/about', status: 'warning', reason: 'duplicate <loc> (first listed on line 4)' },
    { file: 'sitemap.xml', line: 10, target: 'ftp://ex.com/file', status: 'broken', reason: 'invalid <loc> URL (must be absolute http(s)://)' },
    { file: 'sitemap.xml', line: 11, target: '/relative/path', status: 'broken', reason: 'invalid <loc> URL (must be absolute http(s)://)' },
    { file: 'sitemap.xml', line: 12, target: '', status: 'broken', reason: 'empty <loc>' },
    { file: 'sitemap.xml', line: 18, target: 'https://bad host/', status: 'broken', reason: 'invalid <loc> URL (must be absolute http(s)://)' },
  ];
  assert.deepEqual(await auditSitemap(dir), invalid);

  const withBase = await auditSitemap(dir, { baseUrl: 'https://EX.com' });
  assert.deepEqual(withBase.map((f) => [f.line, f.status, f.reason]), [
    [3, 'ok', null],
    [4, 'ok', null],
    [5, 'ok', null],
    [6, 'ok', null],
    [7, 'ok', null],
    [8, 'broken', 'local page not found: missing'],
    [9, 'warning', 'duplicate <loc> (first listed on line 4)'],
    [10, 'broken', 'invalid <loc> URL (must be absolute http(s)://)'],
    [11, 'broken', 'invalid <loc> URL (must be absolute http(s)://)'],
    [12, 'broken', 'empty <loc>'],
    [14, 'ok', null],
    [16, 'broken', 'local page not found: gone/'],
    [17, 'broken', 'local page not found: a/../../secret'],
    [18, 'broken', 'invalid <loc> URL (must be absolute http(s)://)'],
  ]);
  assert.ok(withBase.every((f) => f.file === 'sitemap.xml'));
});

test('auditSitemap honours a baseUrl path prefix and sitemap indexes', async (t) => {
  const dir = await fixture(t, {
    'sitemap.xml': lines(
      '<sitemapindex>',
      '  <sitemap><loc>https://ex.com/docs/sitemap-pages.xml</loc></sitemap>',
      '  <sitemap><loc>https://ex.com/docs/sitemap-old.xml</loc></sitemap>',
      '  <sitemap><loc>https://ex.com/docs</loc></sitemap>',
      '  <sitemap><loc>https://ex.com/docsx/page</loc></sitemap>',
      '  <sitemap><loc>https://ex.com/docs/guide</loc></sitemap>',
      '</sitemapindex>',
    ),
    'sitemap-pages.xml': '',
    'index.html': '',
    'guide/index.html': '',
  });
  assert.deepEqual((await auditSitemap(dir, { baseUrl: 'https://ex.com/docs' })).map((f) => [f.line, f.target, f.status]), [
    [2, 'https://ex.com/docs/sitemap-pages.xml', 'ok'],
    [3, 'https://ex.com/docs/sitemap-old.xml', 'broken'],
    [4, 'https://ex.com/docs', 'ok'],
    [6, 'https://ex.com/docs/guide', 'ok'],
  ]);
});

test('auditSitemap reports a non-sitemap document and rejects an invalid baseUrl', async (t) => {
  const dir = await fixture(t, { 'sitemap.xml': '<html><loc>https://ex.com/</loc></html>' });
  assert.deepEqual(await auditSitemap(dir), [
    { file: 'sitemap.xml', line: 1, target: 'sitemap.xml', status: 'broken', reason: 'missing <urlset> or <sitemapindex> root element' },
  ]);
  const good = await fixture(t, { 'sitemap.xml': urlset('https://ex.com/') });
  await assert.rejects(auditSitemap(good, { baseUrl: 'ex.com' }), TypeError);
});
