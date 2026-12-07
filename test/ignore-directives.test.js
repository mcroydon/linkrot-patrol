import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ignoredLines } from '../src/ignore-directives.js';
import { checkLocalLinks } from '../src/local-check.js';
import { runCli } from '../src/cli.js';

async function fixture(t, files) {
  const dir = await mkdtemp(path.join(tmpdir(), 'linkrot-ignore-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(dir, name), content);
  return dir;
}

async function broken(t, files) {
  const dir = await fixture(t, files);
  return (await checkLocalLinks(dir)).filter((f) => f.status === 'broken').map((f) => [f.file, f.line, f.target]);
}

const sorted = (set) => [...set].sort((a, b) => a - b);

test('(h) ignoredLines handles each directive form on raw strings', () => {
  assert.deepEqual(sorted(ignoredLines('a\nb <!-- linkrot-ignore -->\nc', 'markdown')), [2]);
  assert.deepEqual(sorted(ignoredLines('<!--linkrot-ignore-->x', 'html')), [1]);
  assert.deepEqual(sorted(ignoredLines('x <!--   LinkRot-Ignore\t-->', 'html')), [1]);
  assert.deepEqual(sorted(ignoredLines('<!-- linkrot-ignore-next-line -->\n\n  \nx\ny', 'markdown')), [4]);
  assert.deepEqual(sorted(ignoredLines('a\n<!-- linkrot-ignore-start -->\nb\nc\n<!-- linkrot-ignore-end -->\nd', 'html')), [2, 3, 4, 5]);
  assert.deepEqual(sorted(ignoredLines('a\n<!-- linkrot-ignore-start -->\nb\nc', 'markdown')), [2, 3, 4]);
  assert.deepEqual(sorted(ignoredLines('﻿x <!-- linkrot-ignore -->\r\ny\r\n<!-- linkrot-ignore-next-line -->\r\nz', 'markdown')), [1, 4]);
  assert.deepEqual(sorted(ignoredLines('x <!-- linkrot-ignore-everything -->\n<!-- linkrot-ignore-end -->', 'html')), []);
  assert.deepEqual(sorted(ignoredLines('```\n<!-- linkrot-ignore-start -->\n```\nx', 'markdown')), []);
  assert.deepEqual(sorted(ignoredLines('`<!-- linkrot-ignore -->` x', 'markdown')), []);
  // HTML has no code masking: the directive still counts there.
  assert.deepEqual(sorted(ignoredLines('`<!-- linkrot-ignore -->` x', 'html')), [1]);
  assert.deepEqual(sorted(ignoredLines('', 'markdown')), []);
  assert.deepEqual(sorted(ignoredLines(undefined, 'html')), []);
});

test('(a) same-line directive suppresses only its own line', async (t) => {
  const findings = await broken(t, {
    'index.md': 'see [a](missing-a.md) <!-- linkrot-ignore -->\n[b](missing-b.md)\n',
  });
  assert.deepEqual(findings, [['index.md', 2, 'missing-b.md']]);
});

test('(b) next-line skips blank lines and affects exactly one line', async (t) => {
  const findings = await broken(t, {
    'index.md': '<!-- linkrot-ignore-next-line -->\n\n   \n[a](x.md)\n[b](y.md)\n',
  });
  assert.deepEqual(findings, [['index.md', 5, 'y.md']]);
});

test('(c) start/end block suppresses several lines; unclosed start runs to EOF', async (t) => {
  const findings = await broken(t, {
    'block.md': [
      '[before](b0.md)',
      '<!-- linkrot-ignore-start --> [s](s.md)',
      '[one](b1.md)',
      '<img src="b2.png">',
      '[end](e.md) <!-- linkrot-ignore-end -->',
      '[after](b3.md)',
    ].join('\n'),
    'open.md': '[keep](k.md)\n<!-- linkrot-ignore-start -->\n[x](x.md)\n\n[y](y.md)\n',
  });
  assert.deepEqual(findings, [
    ['block.md', 1, 'b0.md'], ['block.md', 6, 'b3.md'], ['open.md', 1, 'k.md'],
  ]);
});

test('(d) directives inside fenced code or code spans have no effect in Markdown', async (t) => {
  const findings = await broken(t, {
    'fence.md': '```html\n<!-- linkrot-ignore-start -->\n```\n[a](a.md)\n',
    'span.md': 'Use `<!-- linkrot-ignore -->` like [b](b.md)\n`<!-- linkrot-ignore-next-line -->`\n[c](c.md)\n',
  });
  assert.deepEqual(findings, [['fence.md', 4, 'a.md'], ['span.md', 1, 'b.md'], ['span.md', 3, 'c.md']]);
});

test('(e) directives work in .html files', async (t) => {
  const findings = await broken(t, {
    'page.html': [
      '<a href="a.html">a</a> <!-- linkrot-ignore -->',
      '<!-- LINKROT-IGNORE-NEXT-LINE -->',
      '<img src="b.png">',
      '<!-- linkrot-ignore-start -->',
      '<a href="c.html">c</a>',
      '<!-- linkrot-ignore-end -->',
      '<a href="d.html">d</a>',
    ].join('\n'),
  });
  assert.deepEqual(findings, [['page.html', 7, 'd.html']]);
});

test('(f) runCli never fetches suppressed external URLs', async (t) => {
  const dir = await fixture(t, {
    'index.md': '[a](https://ignored.test/a) <!-- linkrot-ignore -->\n<!-- linkrot-ignore-next-line -->\n[b](https://ignored.test/b)\n[c](https://example.com/c)\n',
    'page.html': '<!-- linkrot-ignore-start -->\n<a href="https://ignored.test/d">d</a>\n',
  });
  const calls = [];
  const fetchImpl = async (url) => { calls.push(String(url)); return { status: 200, body: null }; };
  let out = '';
  const stdout = { write: (s) => { out += s; return true; } };
  const stderr = { write: () => true };
  const code = await runCli([dir, '--format', 'json'], { stdout, stderr, fetchImpl });
  assert.equal(code, 0);
  assert.deepEqual(calls, ['https://example.com/c']);
  assert.deepEqual(JSON.parse(out).findings.map((f) => [f.file, f.line, f.target]), [['index.md', 4, 'https://example.com/c']]);
});

test('(g) CRLF and BOM input report the same line numbers as LF input', async (t) => {
  const lines = [
    '[a](missing-a.md) <!-- linkrot-ignore -->',
    '<!-- linkrot-ignore-next-line -->',
    '',
    '[b](missing-b.md)',
    '[c](missing-c.md)',
    '<!-- linkrot-ignore-start -->',
    '<a href="missing-d.html">d</a>',
    '<!-- linkrot-ignore-end -->',
    '[e](missing-e.md)',
  ];
  const lf = await broken(t, { 'doc.md': lines.join('\n') });
  const crlf = await broken(t, { 'doc.md': '﻿' + lines.join('\r\n') });
  assert.deepEqual(lf, [['doc.md', 5, 'missing-c.md'], ['doc.md', 9, 'missing-e.md']]);
  assert.deepEqual(crlf, lf);
});
