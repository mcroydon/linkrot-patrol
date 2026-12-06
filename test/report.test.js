import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatGithub, formatJson, formatMarkdown, formatText, hasFailures, summarizeFindings,
} from '../src/report.js';

const lines = (...l) => l.join('\n') + '\n';
const FINDINGS = [
  { file: 'b.md', line: 10, target: 'x.md', status: 'broken', reason: 'file not found: x.md' },
  { file: 'a.md', line: 3, target: '#intro', status: 'ok', reason: null },
  { file: 'b.md', line: 2, target: 'img.png', status: 'ok', reason: null },
  { file: 'a.md', line: 12, target: 'dir/#x', status: 'skipped', reason: 'cannot verify' },
  { file: 'a.md', line: 7, target: 'https://e.com', status: 'warning', reason: 'redirected' },
];

test('summarizeFindings counts each status', () => {
  assert.deepEqual(summarizeFindings(FINDINGS), { total: 5, ok: 2, broken: 1, warning: 1, skipped: 1 });
  assert.deepEqual(summarizeFindings([]), { total: 0, ok: 0, broken: 0, warning: 0, skipped: 0 });
  assert.deepEqual(summarizeFindings(), { total: 0, ok: 0, broken: 0, warning: 0, skipped: 0 });
});

test('summarizeFindings counts unknown statuses toward total only', () => {
  assert.deepEqual(summarizeFindings([{ status: 'weird' }, { status: 'ok' }]),
    { total: 2, ok: 1, broken: 0, warning: 0, skipped: 0 });
});

test('hasFailures treats broken as failure and warnings only when strict', () => {
  const warnOnly = [{ status: 'ok' }, { status: 'warning' }, { status: 'skipped' }];
  assert.equal(hasFailures(FINDINGS), true);
  assert.equal(hasFailures(warnOnly), false);
  assert.equal(hasFailures(warnOnly, { strict: true }), true);
  assert.equal(hasFailures([{ status: 'ok' }, { status: 'skipped' }], { strict: true }), false);
  assert.equal(hasFailures([]), false);
  assert.equal(hasFailures(), false);
});

test('formatText groups by file in first-appearance order and sorts by line', () => {
  assert.equal(formatText(FINDINGS), lines(
    'b.md',
    '   2  OK      img.png',
    '  10  BROKEN  x.md (file not found: x.md)',
    '',
    'a.md',
    '   3  OK      #intro',
    '   7  WARN    https://e.com (redirected)',
    '  12  SKIP    dir/#x (cannot verify)',
    '',
    '5 links checked: 2 ok, 1 broken, 1 warning, 1 skipped',
  ));
});

test('formatText onlyFailures shows broken and warning but summarizes everything', () => {
  assert.equal(formatText(FINDINGS, { onlyFailures: true }), lines(
    'b.md',
    '  10  BROKEN  x.md (file not found: x.md)',
    '',
    'a.md',
    '  7  WARN    https://e.com (redirected)',
    '',
    '5 links checked: 2 ok, 1 broken, 1 warning, 1 skipped',
  ));
});

test('formatText handles empty and all-clean inputs', () => {
  assert.equal(formatText([]), lines('No links checked.', '', '0 links checked: 0 ok, 0 broken, 0 warnings, 0 skipped'));
  assert.equal(formatText([{ file: 'a.md', line: 1, target: 'b.md', status: 'ok', reason: null }], { onlyFailures: true }),
    lines('No problems found.', '', '1 link checked: 1 ok, 0 broken, 0 warnings, 0 skipped'));
});

test('formatText collapses newlines and tolerates missing line numbers and unknown statuses', () => {
  const out = formatText([{ file: 'a.md', target: 'x\ny', status: 'odd', reason: 'multi\r\nline' }]);
  assert.equal(out.split('\n')[1], '  -  ODD     x y (multi line)');
});

test('formatJson emits pretty summary + findings', () => {
  const out = formatJson(FINDINGS);
  assert.ok(out.endsWith('}\n'));
  assert.match(out, /\n  "summary": \{\n    "total": 5,/);
  const parsed = JSON.parse(out);
  assert.deepEqual(parsed.summary, summarizeFindings(FINDINGS));
  assert.deepEqual(parsed.findings, FINDINGS);
});

test('formatJson supports onlyFailures, custom indent, and normalizes missing fields', () => {
  const filtered = JSON.parse(formatJson(FINDINGS, { onlyFailures: true }));
  assert.deepEqual(filtered.findings.map((f) => f.status), ['broken', 'warning']);
  assert.equal(filtered.summary.total, 5);
  assert.equal(formatJson([], { indent: 0 }),
    '{"summary":{"total":0,"ok":0,"broken":0,"warning":0,"skipped":0},"findings":[]}\n');
  assert.deepEqual(JSON.parse(formatJson([{ file: 'a.md', target: 't', status: 'ok' }])).findings,
    [{ file: 'a.md', line: null, target: 't', status: 'ok', reason: null }]);
});

test('formatMarkdown renders a summary header and table', () => {
  assert.equal(formatMarkdown(FINDINGS), lines(
    '## ❌ Link check report',
    '',
    '**5 links checked: 2 ok, 1 broken, 1 warning, 1 skipped**',
    '',
    '| Status | File | Line | Target | Reason |',
    '| --- | --- | ---: | --- | --- |',
    '| ✅ ok | `b.md` | 2 | `img.png` |  |',
    '| ❌ broken | `b.md` | 10 | `x.md` | file not found: x.md |',
    '| ✅ ok | `a.md` | 3 | `#intro` |  |',
    '| ⚠️ warning | `a.md` | 7 | `https://e.com` | redirected |',
    '| ⏭️ skipped | `a.md` | 12 | `dir/#x` | cannot verify |',
  ));
});

test('formatMarkdown onlyFailures, custom title, and header icon reflect severity', () => {
  const out = formatMarkdown(FINDINGS, { onlyFailures: true, title: 'Docs links' });
  assert.ok(out.startsWith('## ❌ Docs links\n'));
  assert.equal(out.split('\n').filter((l) => l.startsWith('| ')).length, 4);
  assert.doesNotMatch(out, /img\.png|#intro|dir\/#x/);
  assert.ok(formatMarkdown([{ file: 'a', line: 1, target: 'b', status: 'warning', reason: 'r' }]).startsWith('## ⚠️ '));
  assert.equal(formatMarkdown([{ file: 'a', line: 1, target: 'b', status: 'ok', reason: null }], { onlyFailures: true }), lines(
    '## ✅ Link check report', '', '**1 link checked: 1 ok, 0 broken, 0 warnings, 0 skipped**', '', '_No problems found._',
  ));
  assert.match(formatMarkdown([]), /_No links checked\._\n$/);
});

test('formatMarkdown escapes pipes, backticks, markup, and newlines', () => {
  const out = formatMarkdown([{
    file: 'a|b.md', line: 4, target: 'x`y|z', status: 'broken', reason: 'bad | <b>*thing*</b>\nnext',
  }]);
  const row = out.trimEnd().split('\n').at(-1);
  assert.equal(row, '| ❌ broken | `a\\|b.md` | 4 | ``x`y\\|z`` | bad \\| \\<b\\>\\*thing\\*\\</b\\> next |');
  assert.match(formatMarkdown([{ file: 'f', line: 1, target: '`x`', status: 'ok' }]), /\| `` `x` `` \|/);
});

test('formatGithub emits ::error/::warning annotations then the summary line', () => {
  assert.equal(formatGithub(FINDINGS), lines(
    '::error file=b.md,line=10,title=Broken link::x.md: file not found: x.md',
    '::warning file=a.md,line=7,title=Broken link::https://e.com: redirected',
    '5 links checked: 2 ok, 1 broken, 1 warning, 1 skipped',
  ));
  assert.equal(formatGithub(FINDINGS, { onlyFailures: true }), formatGithub(FINDINGS));
});

test('formatGithub emits no annotations for ok and skipped findings', () => {
  const out = formatGithub([
    { file: 'a.md', line: 1, target: 'b.md', status: 'ok', reason: null },
    { file: 'a.md', line: 2, target: 'dir/#x', status: 'skipped', reason: 'cannot verify' },
  ]);
  assert.equal(out, lines('2 links checked: 1 ok, 0 broken, 0 warnings, 1 skipped'));
});

test('formatGithub omits line= unless line is a finite integer >= 1', () => {
  for (const line of [undefined, null, 0, -3, 1.5, NaN, Infinity, '4']) {
    const [first] = formatGithub([{ file: 'a.md', line, target: 'x', status: 'broken', reason: 'gone' }]).split('\n');
    assert.equal(first, '::error file=a.md,title=Broken link::x: gone', String(line));
  }
  assert.match(formatGithub([{ file: 'a.md', line: 1, target: 'x', status: 'broken', reason: 'r' }]), /,line=1,/);
});

test('formatGithub escapes %, CR/LF, ":" and "," per the workflow-command spec', () => {
  const finding = { file: 'a,b:c%.md\r\n', line: 2, target: 'x%y', status: 'warning', reason: 'one\r\ntwo: a,b' };
  const [first] = formatGithub([finding], { title: 'T: a,b%\n' }).split('\n');
  assert.equal(first, '::warning file=a%2Cb%3Ac%25.md%0D%0A,line=2,title=T%3A a%2Cb%25%0A::x%25y: one%0D%0Atwo: a,b');
});

test('formatGithub orders by first-appearance file, then line', () => {
  const f = (file, line) => ({ file, line, target: `${file}#${line}`, status: 'broken', reason: 'r' });
  const out = formatGithub([f('z.md', 9), f('a.md', 5), f('z.md', 1), f('a.md', 2), f('m.md', 3)]);
  const order = out.split('\n').filter((l) => l.startsWith('::')).map((l) => l.match(/::([^:]+): r$/)[1]);
  assert.deepEqual(order, ['z.md#1', 'z.md#9', 'a.md#2', 'a.md#5', 'm.md#3']);
});

test('formatGithub with no findings prints only the summary line', () => {
  assert.equal(formatGithub([]), lines('0 links checked: 0 ok, 0 broken, 0 warnings, 0 skipped'));
  assert.equal(formatGithub(), formatGithub([]));
});
