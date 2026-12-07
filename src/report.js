// Reporters for `{ file, line, target, status, reason }` findings (see local-check.js).
// Statuses: 'ok', 'broken', 'warning', 'skipped'. Each formatter returns a
// newline-terminated string ready to write to stdout or a file.

const STATUSES = ['ok', 'broken', 'warning', 'skipped'];
const PROBLEMS = new Set(['broken', 'warning']);
const TEXT_LABEL = { ok: 'OK', broken: 'BROKEN', warning: 'WARN', skipped: 'SKIP' };
const MD_LABEL = { ok: '✅ ok', broken: '❌ broken', warning: '⚠️ warning', skipped: '⏭️ skipped' };

/** Count findings by status. Unknown statuses count toward `total` only. */
export function summarizeFindings(findings = []) {
  const summary = { total: 0, ok: 0, broken: 0, warning: 0, skipped: 0 };
  for (const f of findings) {
    summary.total++;
    if (STATUSES.includes(f?.status)) summary[f.status]++;
  }
  return summary;
}

/** True if any finding is broken (or a warning, when `strict: true`). */
export function hasFailures(findings = [], { strict = false } = {}) {
  return findings.some((f) => f?.status === 'broken' || (strict && f?.status === 'warning'));
}

/** Human-readable summary grouped by file. Options: `onlyFailures`. */
export function formatText(findings = [], { onlyFailures = false } = {}) {
  const summary = summarizeFindings(findings);
  const groups = groupByFile(select(findings, onlyFailures));
  const out = [];
  for (const [file, items] of groups) {
    out.push(file);
    const width = Math.max(...items.map((f) => lineOf(f).length));
    for (const f of items) {
      const label = (TEXT_LABEL[f.status] ?? String(f.status ?? '?').toUpperCase()).padEnd(6);
      const reason = f.reason ? ` (${oneLine(f.reason)})` : '';
      out.push(`  ${lineOf(f).padStart(width)}  ${label}  ${oneLine(f.target)}${reason}`);
    }
    out.push('');
  }
  if (groups.size === 0) out.push(summary.total === 0 ? 'No links checked.' : 'No problems found.', '');
  out.push(summaryLine(summary));
  return out.join('\n') + '\n';
}

/** Pretty JSON `{ summary, findings }`. Options: `onlyFailures`, `indent` (default 2). */
export function formatJson(findings = [], { onlyFailures = false, indent = 2 } = {}) {
  const items = select(findings, onlyFailures).map((f) => ({
    file: f.file, line: f.line ?? null, target: f.target, status: f.status, reason: f.reason ?? null,
    ...(f.finalUrl === undefined ? {} : { finalUrl: f.finalUrl, redirects: f.redirects }),
  }));
  return JSON.stringify({ summary: summarizeFindings(findings), findings: items }, null, indent) + '\n';
}

/**
 * GitHub-flavored Markdown report for PR comments.
 * Options: `onlyFailures`, `title` (default 'Link check report').
 */
export function formatMarkdown(findings = [], { onlyFailures = false, title = 'Link check report' } = {}) {
  const summary = summarizeFindings(findings);
  const icon = summary.broken ? '❌' : summary.warning ? '⚠️' : '✅';
  const out = [`## ${icon} ${title}`, '', `**${summaryLine(summary)}**`, ''];
  const rows = [...groupByFile(select(findings, onlyFailures)).values()].flat();
  if (rows.length === 0) {
    out.push(summary.total === 0 ? '_No links checked._' : '_No problems found._');
  } else {
    out.push('| Status | File | Line | Target | Reason |', '| --- | --- | ---: | --- | --- |');
    for (const f of rows) {
      const status = MD_LABEL[f.status] ?? cell(f.status ?? '?');
      out.push(`| ${status} | ${code(f.file)} | ${lineOf(f)} | ${code(f.target)} | ${f.reason ? cell(f.reason) : ''} |`);
    }
  }
  return out.join('\n') + '\n';
}

/**
 * GitHub Actions workflow commands (`::error` / `::warning`) for broken and
 * warning findings, followed by the summary line. Options: `title` (default
 * 'Broken link'); `onlyFailures` is accepted for parity, since ok/skipped
 * findings never produce annotations.
 */
export function formatGithub(findings = [], { title = 'Broken link' } = {}) {
  const out = [];
  for (const items of groupByFile(select(findings, true)).values()) {
    for (const f of items) {
      const level = f.status === 'broken' ? 'error' : 'warning';
      const props = [`file=${escapeProperty(f.file ?? '(unknown)')}`];
      if (Number.isInteger(f.line) && f.line >= 1) props.push(`line=${f.line}`);
      props.push(`title=${escapeProperty(title)}`);
      const message = f.reason ? `${f.target ?? ''}: ${f.reason}` : String(f.target ?? '');
      out.push(`::${level} ${props.join(',')}::${escapeData(message)}`);
    }
  }
  out.push(summaryLine(summarizeFindings(findings)));
  return out.join('\n') + '\n';
}

// Workflow-command escaping (see @actions/core `escapeData` / `escapeProperty`).
const escapeData = (s) => String(s ?? '').replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (s) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

function select(findings, onlyFailures) {
  return onlyFailures ? findings.filter((f) => PROBLEMS.has(f?.status)) : findings;
}

// Preserve first-appearance file order; sort each file's findings by line (stable).
// Exported for sibling reporters (sarif.js); not part of the public API.
export function groupByFile(findings) {
  const groups = new Map();
  for (const f of findings) {
    const key = String(f.file ?? '(unknown)');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  for (const items of groups.values()) items.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  return groups;
}

function summaryLine({ total, ok, broken, warning, skipped }) {
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  return `${plural(total, 'link')} checked: ${ok} ok, ${broken} broken, ${plural(warning, 'warning')}, ${skipped} skipped`;
}

const lineOf = (f) => (Number.isFinite(f.line) ? String(f.line) : '-');
const oneLine = (s) => String(s ?? '').replace(/\s*[\r\n]+\s*/g, ' ');

// Escape a value for a GFM table cell.
function cell(s) {
  return oneLine(s).replace(/[\\`*_[\]<>|]/g, '\\$&');
}

// Inline code span that survives backticks and table pipes.
function code(s) {
  const text = oneLine(s).replace(/\|/g, '\\|');
  if (!text) return '';
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}
