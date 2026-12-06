import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSarif } from '../src/sarif.js';

const F = (file, line, status, target = 'x', reason = 'r') => ({ file, line, target, status, reason });
const parse = (findings, opts) => JSON.parse(formatSarif(findings, opts));
const results = (findings, opts) => parse(findings, opts).runs[0].results;

test('formatSarif emits the SARIF 2.1.0 schema, version, and driver', () => {
  const out = formatSarif([F('a.md', 1, 'broken')], { toolVersion: '1.2.3' });
  assert.ok(out.endsWith('}\n'));
  const log = JSON.parse(out);
  assert.equal(log.$schema, 'https://json.schemastore.org/sarif-2.1.0.json');
  assert.equal(log.version, '2.1.0');
  assert.equal(log.runs.length, 1);
  const { driver } = log.runs[0].tool;
  assert.equal(driver.name, 'linkrot-patrol');
  assert.equal(driver.version, '1.2.3');
  assert.deepEqual(driver.rules.map((r) => r.id), ['linkrot/broken-link', 'linkrot/link-warning']);
  assert.equal('version' in parse([]).runs[0].tool.driver, false);
});

test('formatSarif maps broken to error and warning to warning', () => {
  const [a, b] = results([F('a.md', 1, 'broken'), F('a.md', 2, 'warning')]);
  assert.equal(a.level, 'error');
  assert.equal(a.ruleId, 'linkrot/broken-link');
  assert.equal(b.level, 'warning');
  assert.equal(b.ruleId, 'linkrot/link-warning');
});

test('formatSarif omits ok and skipped findings regardless of onlyFailures', () => {
  const findings = [F('a.md', 1, 'ok'), F('a.md', 2, 'skipped'), F('a.md', 3, 'broken')];
  for (const onlyFailures of [false, true]) {
    const out = results(findings, { onlyFailures });
    assert.equal(out.length, 1);
    assert.equal(out[0].locations[0].physicalLocation.region.startLine, 3);
  }
});

test('formatSarif ruleIndex points at the matching rule', () => {
  const log = parse([F('a.md', 1, 'warning'), F('a.md', 2, 'broken')]);
  const { rules } = log.runs[0].tool.driver;
  for (const r of log.runs[0].results) assert.equal(rules[r.ruleIndex].id, r.ruleId);
});

test('formatSarif omits region unless line is a finite integer >= 1', () => {
  for (const line of [undefined, null, 0, -1, 1.5, NaN, Infinity, '3']) {
    const [r] = results([F('a.md', line, 'broken')]);
    assert.equal('region' in r.locations[0].physicalLocation, false, String(line));
  }
  assert.deepEqual(results([F('a.md', 7, 'broken')])[0].locations[0].physicalLocation.region, { startLine: 7 });
});

test('formatSarif URI-encodes file paths with forward slashes and %SRCROOT%', () => {
  const loc = (file) => results([F(file, 1, 'broken')])[0].locations[0].physicalLocation.artifactLocation;
  assert.deepEqual(loc('docs/my page.md'), { uri: 'docs/my%20page.md', uriBaseId: '%SRCROOT%' });
  assert.equal(loc('docs/café.md').uri, 'docs/caf%C3%A9.md');
  assert.equal(loc('docs\\win.md').uri, 'docs/win.md');
});

test('formatSarif message is "<target>: <reason>" with newlines collapsed', () => {
  const [a, b, c] = results([
    F('a.md', 1, 'broken', 'https://x.test/', 'HTTP 404\nNot Found'),
    F('a.md', 2, 'warning', 'y.md', null),
    F('a.md', 3, 'warning', 'z\r\n.md', ''),
  ]);
  assert.equal(a.message.text, 'https://x.test/: HTTP 404 Not Found');
  assert.equal(b.message.text, 'y.md');
  assert.equal(c.message.text, 'z .md');
});

test('formatSarif orders by first-appearance file, then line', () => {
  const out = results([F('z.md', 9, 'broken'), F('a.md', 5, 'broken'), F('z.md', 1, 'warning'), F('a.md', 2, 'broken')]);
  assert.deepEqual(
    out.map((r) => `${r.locations[0].physicalLocation.artifactLocation.uri}:${r.locations[0].physicalLocation.region.startLine}`),
    ['z.md:1', 'z.md:9', 'a.md:2', 'a.md:5'],
  );
});

test('formatSarif round-trips and yields results: [] for empty or clean input', () => {
  for (const findings of [[], [F('a.md', 1, 'ok'), F('b.md', 2, 'skipped')]]) {
    const out = formatSarif(findings);
    assert.deepEqual(JSON.parse(JSON.stringify(JSON.parse(out))), JSON.parse(out));
    assert.deepEqual(JSON.parse(out).runs[0].results, []);
  }
  assert.equal(formatSarif(), formatSarif([]));
});
