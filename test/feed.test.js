import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli.js';
import { auditFeeds, parseFeedXml } from '../src/feed.js';

const lines = (...l) => l.join('\n');
const RELATIVE = 'relative URL in feed (feed readers need absolute URLs)';

async function fixture(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'linkrot-feed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  return dir;
}

test('parseFeedXml reads RSS channel/item links, enclosures, and permalink guids', () => {
  const xml = lines(
    '<?xml version="1.0"?>',
    '<rss version="2.0"><channel>',
    '  <link>https://ex.com/</link>',
    '  <item><link>https://ex.com/a?x=1&amp;y=2</link>',
    '    <guid>https://ex.com/a</guid>',
    '    <enclosure url="https://ex.com/a.mp3" length="1"/>',
    '    <description><![CDATA[<link>https://hidden.example/</link>]]></description></item>',
    '  <item><link>',
    '    https://ex.com/b',
    '  </link><guid isPermaLink="false">tag:ex.com,2026:b</guid>',
    '    <guid isPermaLink="true"><![CDATA[https://ex.com/p?a&amp;b]]></guid></item>',
    '  <!-- <item><link>https://commented.example/</link></item> -->',
    '</channel></rss>',
  );
  assert.deepEqual(parseFeedXml(xml), {
    kind: 'rss',
    urls: [
      { url: 'https://ex.com/', line: 3, source: 'link' },
      { url: 'https://ex.com/a?x=1&y=2', line: 4, source: 'link' },
      { url: 'https://ex.com/a', line: 5, source: 'guid' },
      { url: 'https://ex.com/a.mp3', line: 6, source: 'enclosure' },
      { url: 'https://ex.com/b', line: 8, source: 'link' },
      { url: 'https://ex.com/p?a&amp;b', line: 11, source: 'guid' },
    ],
  });
});

test('parseFeedXml reads Atom links with rel defaulting, enclosures, comments, CDATA, and entities', () => {
  const xml = lines(
    '<?xml version="1.0"?>',
    '<!-- <link href="https://hidden.example/"/> -->',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    '  <link href="https://ex.com/"/><link rel="self" href="https://ex.com/atom.xml"/>',
    '  <entry><link rel="alternate" href="https://ex.com/a?x=1&amp;y=&#x32;"/>',
    '    <link rel="enclosure"',
    '          href="https://ex.com/a.mp3"/><link rel="related" href="https://ex.com/r"/>',
    '    <content type="html"><![CDATA[<link href="https://cdata.example/"/>]]></content></entry>',
    '</feed>',
  );
  assert.deepEqual(parseFeedXml(xml), {
    kind: 'atom',
    urls: [
      { url: 'https://ex.com/', line: 4, source: 'link' },
      { url: 'https://ex.com/a?x=1&y=2', line: 5, source: 'link' },
      { url: 'https://ex.com/a.mp3', line: 6, source: 'enclosure' },
    ],
  });
});

test('parseFeedXml returns kind "unknown" with no urls for other roots and empty input', () => {
  assert.deepEqual(parseFeedXml('<html><link href="https://ex.com/"></html>'), { kind: 'unknown', urls: [] });
  assert.deepEqual(parseFeedXml(''), { kind: 'unknown', urls: [] });
});

test('auditFeeds returns [] when no feed files exist', async (t) => {
  assert.deepEqual(await auditFeeds(await fixture(t, { 'index.html': '' })), []);
});

test('auditFeeds maps baseUrl URLs to local pages and flags relative URLs', async (t) => {
  const dir = await fixture(t, {
    'feed.xml': lines(
      '<rss><channel>',
      '<item><link>https://ex.com/posts/present</link><guid>https://ex.com/posts/missing</guid></item>',
      '<item><link>https://other.com/x</link><enclosure url="ftp://ex.com/a.mp3"/></item>',
      '<item><link>/posts/rel</link></item>',
      '</channel></rss>',
    ),
    'posts/present/index.html': '',
  });
  const externalRefs = [];
  assert.deepEqual(await auditFeeds(dir, { baseUrl: 'https://ex.com/', externalRefs }), [
    { file: 'feed.xml', line: 2, target: 'https://ex.com/posts/present', status: 'ok', reason: null },
    { file: 'feed.xml', line: 2, target: 'https://ex.com/posts/missing', status: 'broken', reason: 'local file not found: posts/missing' },
    { file: 'feed.xml', line: 3, target: 'ftp://ex.com/a.mp3', status: 'broken', reason: 'invalid feed URL (must be absolute http(s)://)' },
    { file: 'feed.xml', line: 4, target: '/posts/rel', status: 'warning', reason: RELATIVE },
  ]);
  assert.deepEqual(externalRefs, [{ file: 'feed.xml', line: 3, target: 'https://other.com/x' }]);
});

test('auditFeeds resolves enclosures through publicDir and flags non-feed documents', async (t) => {
  const dir = await fixture(t, {
    'atom.xml': '<feed>\n<link rel="enclosure" href="https://ex.com/media/ep1.mp3"/>\n<link href="https://ex.com/media/ep1.mp3"/></feed>',
    'notfeed.xml': '<html></html>',
    'public/media/ep1.mp3': 'x',
  });
  const opts = { baseUrl: 'https://ex.com', publicDir: 'public' };
  assert.deepEqual((await auditFeeds(dir, opts)).map((f) => [f.line, f.status]), [[2, 'ok'], [3, 'broken']]);
  assert.deepEqual(await auditFeeds(dir, { ...opts, files: ['notfeed.xml'] }), [
    { file: 'notfeed.xml', line: 1, target: 'notfeed.xml', status: 'warning', reason: 'not an RSS or Atom feed (root element is neither <rss> nor <feed>)' },
  ]);
});

test('CLI --feeds --offline reports feed findings as JSON with exit code 1', async (t) => {
  const dir = await fixture(t, {
    'index.html': '<p>home</p>',
    'posts/hello.html': '',
    'feed.xml': lines(
      '<rss><channel>',
      '<link>https://example.com/posts/hello</link>',
      '<item><link>https://example.com/posts/gone</link></item>',
      '<item><link>https://elsewhere.example/x</link></item>',
      '</channel></rss>',
    ),
  });
  let out = '';
  const io = {
    stdout: { write: (s) => { out += s; return true; } },
    stderr: { write: () => true },
    fetchImpl: async () => { throw new Error('network disabled in tests'); },
  };
  const code = await runCli([dir, '--feeds', '--offline', '--format', 'json', '--base-url', 'https://example.com/'], io);
  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(out).findings, [
    { file: 'feed.xml', line: 2, target: 'https://example.com/posts/hello', status: 'ok', reason: null },
    { file: 'feed.xml', line: 3, target: 'https://example.com/posts/gone', status: 'broken', reason: 'local file not found: posts/gone' },
  ]);
});
