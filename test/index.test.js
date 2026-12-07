import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import * as api from '../src/index.js';
import * as cache from '../src/cache.js';
import * as cli from '../src/cli.js';
import * as feed from '../src/feed.js';
import * as httpCheck from '../src/http-check.js';
import * as ignoreDirectives from '../src/ignore-directives.js';
import * as localCheck from '../src/local-check.js';
import * as markdown from '../src/markdown.js';
import * as report from '../src/report.js';
import * as sarif from '../src/sarif.js';
import * as sitemap from '../src/sitemap.js';
import * as socialCard from '../src/social-card.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const EXPECTED = {
  parseMarkdown: markdown, extractLinks: markdown, extractHeadings: markdown, slugify: markdown, createSlugger: markdown,
  checkLocalLinks: localCheck, parseHtml: localCheck, documentKind: localCheck,
  ignoredLines: ignoreDirectives,
  checkExternalLinks: httpCheck,
  loadCache: cache, saveCache: cache,
  auditSocialCards: socialCard, auditSocialCardHtml: socialCard,
  parseSitemapXml: sitemap, auditSitemap: sitemap,
  parseFeedXml: feed, auditFeeds: feed,
  formatText: report, formatJson: report, formatMarkdown: report, formatGithub: report, summarizeFindings: report, hasFailures: report,
  formatSarif: sarif,
  runCli: cli, parseCliArgs: cli, UsageError: cli, USAGE: cli,
};

test('index re-exports the public API from each module', () => {
  for (const [name, mod] of Object.entries(EXPECTED)) {
    assert.ok(name in api, `missing export: ${name}`);
    assert.equal(api[name], mod[name], `${name} is not the module's own export`);
  }
  assert.deepEqual(Object.keys(api).sort(), Object.keys(EXPECTED).sort());
  assert.equal(typeof api.USAGE, 'string');
  assert.ok(new api.UsageError('x') instanceof Error);
});

test('package.json points main and exports at src/index.js', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.main, 'src/index.js');
  assert.deepEqual(pkg.exports, { '.': './src/index.js' });
  assert.equal(pkg.type, 'module');
});

// Backticked spans in a table cell, skipping those inside parenthetical notes
// (outside backticks), with call signatures like `runCli(argv, io)` reduced to the name.
function exportNames(cell) {
  const names = [];
  let depth = 0;
  let code = null;
  for (const ch of cell) {
    if (code !== null) {
      if (ch === '`') {
        if (depth === 0) names.push(code.replace(/\(.*$/s, '').trim());
        code = null;
      } else {
        code += ch;
      }
    } else if (ch === '`') {
      code = '';
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
    }
  }
  return names;
}

function readmeExports(readme) {
  const lines = readme.split(/\r?\n/);
  const start = lines.findIndex((l) => /^Exports:\s*$/.test(l));
  assert.notEqual(start, -1, 'README.md has an "Exports:" section');
  const rows = [];
  let inTable = false;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('|')) {
      inTable = true;
      rows.push(line);
    } else if (inTable) {
      break;
    }
  }
  const names = [];
  for (const row of rows.slice(2)) { // skip the header and separator rows
    const cells = row.split(/(?<!\\)\|/).slice(1, -1);
    assert.equal(cells.length, 2, `unexpected Exports row: ${row}`);
    names.push(...exportNames(cells[1]));
  }
  return names;
}

test('exportNames strips signatures and ignores parenthetical notes', () => {
  assert.deepEqual(exportNames(' `a`, `b(x, y)` (see `c`), `d` (`e` and (`f`)) '), ['a', 'b', 'd']);
});

test('README.md Exports table lists exactly the public API', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const names = readmeExports(readme);
  for (const name of names) assert.match(name, /^[A-Za-z_$][\w$]*$/, `not an identifier: ${name}`);
  assert.equal(new Set(names).size, names.length, 'README.md lists an export twice');
  assert.deepEqual([...names].sort(), Object.keys(api).sort());
});

test('README.md has no broken relative links or anchors', async () => {
  const findings = await api.checkLocalLinks(ROOT, { ignore: ['node_modules', '.git', '.factory'] });
  const readme = findings.filter((f) => f.file === 'README.md');
  assert.ok(readme.length > 0, 'expected README.md links to be checked');
  assert.deepEqual(readme.filter((f) => f.status !== 'ok'), []);
});
