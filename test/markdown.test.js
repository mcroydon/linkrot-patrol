import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSlugger, extractHeadings, extractLinks, parseMarkdown, slugify } from '../src/markdown.js';

const md = (...lines) => lines.join('\n');
const urls = (src) => extractLinks(src).map((l) => l.url);
const pairs = (src, a, b) => extractLinks(src).map((l) => [l[a], l[b]]);

test('inline links, images and autolinks with line and column', () => {
  assert.deepEqual(extractLinks('a [b](u) c ![d](v) <https://w>'), [
    { type: 'inline', text: 'b', url: 'u', line: 1, column: 3 },
    { type: 'image', text: 'd', url: 'v', line: 1, column: 12 },
    { type: 'autolink', text: 'https://w', url: 'https://w', line: 1, column: 20 },
  ]);
});

test('inline destinations: titles, angle brackets, balanced parens, empty', () => {
  const src = '[w](https://en.wikipedia.org/wiki/Foo_(bar)) [t](https://x.com "Title") ' +
    "[q](https://q.com 'T') [s](<https://x.com/a b>) [e]() [esc](https://x.com/a\\_b)";
  assert.deepEqual(urls(src), [
    'https://en.wikipedia.org/wiki/Foo_(bar)', 'https://x.com', 'https://q.com', 'https://x.com/a b', '', 'https://x.com/a_b',
  ]);
  assert.deepEqual(urls('[x](not closed and [y] (https://space)'), [], 'malformed links are ignored');
});

test('images nested in link text (badges) are both extracted', () => {
  assert.deepEqual(extractLinks('[![build](https://ci.example/badge.svg)](https://ci.example/job)'), [
    { type: 'inline', text: '![build](https://ci.example/badge.svg)', url: 'https://ci.example/job', line: 1, column: 1 },
    { type: 'image', text: 'build', url: 'https://ci.example/badge.svg', line: 1, column: 2 },
  ]);
});

test('reference-style links: full, collapsed, shortcut, images, case-insensitive labels', () => {
  const src = md(
    'Read [the guide][guide] and [Guide][] and [guide].',
    '![Logo][logo-img]',
    '',
    '[guide]: https://example.com/guide "Guide"',
    '[Logo-Img]: <https://example.com/logo.png>',
  );
  const guide = { url: 'https://example.com/guide', line: 1, reference: 'guide', definitionLine: 4 };
  const logo = { url: 'https://example.com/logo.png', line: 2, reference: 'logo-img', definitionLine: 5 };
  const result = parseMarkdown(src);
  assert.deepEqual(result.links, [
    { type: 'reference', text: 'the guide', column: 6, ...guide },
    { type: 'reference', text: 'Guide', column: 29, ...guide },
    { type: 'reference', text: 'guide', column: 43, ...guide },
    { type: 'image', text: 'Logo', column: 1, ...logo },
  ]);
  assert.deepEqual(result.definitions, [
    { label: 'guide', url: 'https://example.com/guide', line: 4 },
    { label: 'logo-img', url: 'https://example.com/logo.png', line: 5 },
  ]);
});

test('reference labels normalize whitespace; first definition wins; forward refs resolve', () => {
  const src = md('[x][My   Label]', '[my label]: https://first', '[MY LABEL]: https://second');
  assert.deepEqual(urls(src), ['https://first']);
  assert.equal(parseMarkdown(src).definitions.length, 2);
});

test('undefined references and footnotes are not links', () => {
  const result = parseMarkdown(md('[nope][missing] and [also nope] and Text[^1].', '', '[^1]: https://footnote'));
  assert.deepEqual([result.links, result.definitions], [[], []]);
});

test('autolinks: URLs and emails, but not HTML tags', () => {
  assert.deepEqual(pairs('Visit <https://example.com/a?b=1> or <ops@example.com>, not <div> or <a b>.', 'type', 'url'), [
    ['autolink', 'https://example.com/a?b=1'],
    ['autolink', 'mailto:ops@example.com'],
  ]);
});

test('links inside fenced code blocks are ignored', () => {
  const src = md('[a](https://one)', '```js', '[b](https://two) <https://two>', '```',
    '~~~', '[c](https://three)', '~~~', '[d](https://four)');
  assert.deepEqual(pairs(src, 'url', 'line'), [['https://one', 1], ['https://four', 8]]);
});

test('fences: close rules, unclosed fences, and hidden definitions', () => {
  assert.deepEqual(urls(md('````md', '```', '[x](https://in)', '~~~~', '````', '[y](https://after)')), ['https://after']);
  assert.deepEqual(urls(md('[a](https://a)', '```', '[b](https://b)')), ['https://a']);
  const hidden = parseMarkdown(md('```', '[a]: https://hidden', '```', 'see [a]'));
  assert.deepEqual([hidden.links, hidden.definitions], [[], []]);
});

test('links inside inline code spans are ignored', () => {
  assert.deepEqual(urls('Use `[x](https://no)` but [y](https://yes)'), ['https://yes']);
  assert.deepEqual(urls('`` a ` [x](https://no) `` [y](https://yes)'), ['https://yes']);
  assert.deepEqual(urls('a ` b [x](https://x)'), ['https://x']);
  assert.deepEqual(urls('[`code` text](https://ok)'), ['https://ok']);
});

test('backslash escapes prevent links', () => {
  assert.deepEqual(pairs('\\[x](https://no) and \\![y](https://img)', 'type', 'url'), [['inline', 'https://img']]);
});

test('line numbers across blank lines, CRLF/CR and multiple links per line', () => {
  const src = 'one [a](https://a)\r\n\r\ntwo [b](https://b) [c](https://c)\r[d](https://d)';
  assert.deepEqual(extractLinks(src).map((l) => l.line), [1, 3, 3, 4]);
});

test('slugify follows GitHub anchor rules', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world');
  assert.equal(slugify("What's new? (v2.0)"), 'whats-new-v20');
  assert.equal(slugify('a - b'), 'a---b');
  assert.equal(slugify('Rocket 🚀 Launch'), 'rocket--launch');
  assert.equal(slugify('Café Über'), 'café-über');
  assert.equal(slugify('my_func()'), 'my_func');
});

test('slugger suffixes duplicates and avoids collisions', () => {
  const s = createSlugger();
  assert.deepEqual(['Foo', 'Foo', 'Foo 1', 'Foo'].map(s.slug), ['foo', 'foo-1', 'foo-1-1', 'foo-2']);
  assert.deepEqual(['a', 'a-1', 'a', 'a'].map(s.slug), ['a', 'a-1', 'a-2', 'a-3']);
  s.reset();
  assert.equal(s.slug('Foo'), 'foo');
});

test('ATX headings with levels, closing hashes, duplicates and line numbers', () => {
  const src = md('# Intro', 'text', '### Closing ###', '#NoSpace', '####### seven', '## Intro', '# Intro');
  assert.deepEqual(extractHeadings(src), [
    { level: 1, text: 'Intro', slug: 'intro', line: 1 },
    { level: 3, text: 'Closing', slug: 'closing', line: 3 },
    { level: 2, text: 'Intro', slug: 'intro-1', line: 6 },
    { level: 1, text: 'Intro', slug: 'intro-2', line: 7 },
  ]);
});

test('setext headings, but not thematic breaks or list items', () => {
  const src = md('Title', '=====', '', 'Sub', '---', '', 'para', '', '---', '- item', '---');
  assert.deepEqual(extractHeadings(src), [
    { level: 1, text: 'Title', slug: 'title', line: 1 },
    { level: 2, text: 'Sub', slug: 'sub', line: 4 },
  ]);
});

test('heading slugs strip inline Markdown and HTML', () => {
  const src = md(
    '## [Link](https://x) and `code` and **bold** _em_',
    '# The `__init__` method',
    '# <code>API</code> Reference',
    '# Q&amp;A &#35;1',
    '# snake_case_name',
  );
  assert.deepEqual(extractHeadings(src).map((h) => h.slug),
    ['link-and-code-and-bold-em', 'the-__init__-method', 'api-reference', 'qa-1', 'snake_case_name']);
});

const undef = (src) => parseMarkdown(src).undefinedReferences;

test('undefinedReferences: full reference with a missing label', () => {
  assert.deepEqual(undef('See [a][missing] here.'), [{ label: 'missing', text: 'a', line: 1, column: 5 }]);
  assert.deepEqual(undef(md('x', '  [b][Two  Words]')), [{ label: 'two words', text: 'b', line: 2, column: 3 }]);
  assert.deepEqual(parseMarkdown('').undefinedReferences, []);
});

test('undefinedReferences: labels match case-insensitively and definitions may follow their use', () => {
  const src = md('[a][Missing] and [c][]', '', '[missing]: x', '[C]: y');
  assert.deepEqual(undef(src), []);
  assert.deepEqual(extractLinks(src).map((l) => [l.type, l.url, l.reference]),
    [['reference', 'x', 'missing'], ['reference', 'y', 'c']]);
});

test('undefinedReferences: collapsed references and images are reported', () => {
  assert.deepEqual(undef('[A  b][]'), [{ label: 'a b', text: 'A  b', line: 1, column: 1 }]);
  assert.deepEqual(undef('x ![img][nope]'), [{ label: 'nope', text: 'img', line: 1, column: 3 }]);
});

test('undefinedReferences: shortcuts, footnotes, task items and code are not reported', () => {
  const src = md(
    'A shortcut [a] and a footnote[^1] and `[a][b]` in code.',
    '- [ ] todo',
    '- [x] done',
    '```',
    '[a][b] and [c][]',
    '```',
    '[^1]: note',
  );
  assert.deepEqual(undef(src), []);
});

test('undefinedReferences: one report per reference; defined links are unchanged', () => {
  assert.equal(undef('[a][b][c]').length, 1);
  const src = md('[ok][d] [bad][zz]', '[d]: https://d');
  assert.deepEqual(extractLinks(src), [
    { type: 'reference', text: 'ok', url: 'https://d', line: 1, column: 1, reference: 'd', definitionLine: 2 },
  ]);
  assert.deepEqual(undef(src), [{ label: 'zz', text: 'bad', line: 1, column: 9 }]);
});

test('headings in fences are ignored; links in headings are extracted; empty input', () => {
  const result = parseMarkdown(md('```', '# not', '```', '# See [docs](https://d)'));
  assert.deepEqual(result.headings, [{ level: 1, text: 'See [docs](https://d)', slug: 'see-docs', line: 4 }]);
  assert.deepEqual(result.links, [{ type: 'inline', text: 'docs', url: 'https://d', line: 4, column: 7 }]);
  for (const empty of ['', undefined]) assert.deepEqual(parseMarkdown(empty), { links: [], definitions: [], headings: [] });
});
