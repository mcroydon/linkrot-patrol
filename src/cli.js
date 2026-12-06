// `linkrot-patrol` command-line interface: wires the local, external HTTP,
// social-card, and report modules together. `runCli` never calls
// `process.exit`, so tests can drive it in-process.

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { checkExternalLinks } from './http-check.js';
import { checkLocalLinks, documentKind, parseHtml } from './local-check.js';
import { parseMarkdown } from './markdown.js';
import { formatJson, formatMarkdown, formatText, hasFailures } from './report.js';
import { auditSocialCards } from './social-card.js';

const DEFAULT_IGNORE = ['node_modules', '.git'];
const FORMATTERS = { text: formatText, json: formatJson, markdown: formatMarkdown };

export const USAGE = `Usage: linkrot-patrol [dir] [options]

Check Markdown and HTML files under [dir] (default ".") for broken links.

Options:
  --format <text|json|markdown>  Output format (default: text)
  --offline                      Skip external HTTP checks
  --social                       Audit Open Graph / Twitter Card / favicon tags
  --base-url <url>               Site base URL for resolving social-card assets
  --only-failures                Hide ok entries from text/markdown output
  --strict                       Treat warnings as failures
  --timeout <ms>                 Per-request HTTP timeout (default: 10000)
  --ignore <name>                File/directory name to skip (repeatable)
  -h, --help                     Show this help

Exit codes: 0 clean, 1 broken links (or warnings with --strict), 2 invalid usage.
`;

const OPTIONS = {
  format: { type: 'string', default: 'text' },
  offline: { type: 'boolean', default: false },
  social: { type: 'boolean', default: false },
  'base-url': { type: 'string' },
  'only-failures': { type: 'boolean', default: false },
  strict: { type: 'boolean', default: false },
  timeout: { type: 'string' },
  ignore: { type: 'string', multiple: true, default: [] },
  help: { type: 'boolean', short: 'h', default: false },
};

/** Parse argv (without node/script) into options, throwing `UsageError` on bad input. */
export function parseCliArgs(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError(err.message);
  }
  const { values, positionals } = parsed;
  if (positionals.length > 1) throw new UsageError(`expected at most one directory, got ${positionals.length}`);
  if (!Object.hasOwn(FORMATTERS, values.format)) {
    throw new UsageError(`invalid --format "${values.format}" (expected text, json, or markdown)`);
  }
  let timeoutMs;
  if (values.timeout !== undefined) {
    timeoutMs = Number(values.timeout);
    if (!/^\d+$/.test(values.timeout.trim()) || !(timeoutMs > 0)) {
      throw new UsageError(`invalid --timeout "${values.timeout}" (expected a positive number of milliseconds)`);
    }
  }
  const baseUrl = values['base-url'];
  if (baseUrl !== undefined) {
    let url;
    try { url = new URL(baseUrl); } catch { url = null; }
    if (!url || !/^https?:$/.test(url.protocol)) throw new UsageError(`invalid --base-url "${baseUrl}"`);
  }
  return {
    dir: positionals[0] ?? '.',
    format: values.format,
    offline: values.offline,
    social: values.social,
    baseUrl,
    onlyFailures: values['only-failures'],
    strict: values.strict,
    timeoutMs,
    ignore: [...DEFAULT_IGNORE, ...values.ignore],
    help: values.help,
  };
}

/**
 * Run the CLI. `io` may supply `stdout`/`stderr` (objects with `write`), `cwd`,
 * and `fetchImpl` (passed to the HTTP checker). Resolves to an exit code.
 */
export async function runCli(argv = [], io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    stderr.write(`linkrot-patrol: ${err.message}\n\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    stdout.write(USAGE);
    return 0;
  }
  const root = path.resolve(io.cwd ?? process.cwd(), opts.dir);
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) {
    stderr.write(`linkrot-patrol: not a directory: ${opts.dir}\n`);
    return 2;
  }

  const findings = await checkLocalLinks(root, { ignore: opts.ignore });
  if (!opts.offline) {
    const refs = await collectExternalRefs(root, opts.ignore);
    findings.push(...await checkExternalLinks(refs, { timeoutMs: opts.timeoutMs, fetchImpl: io.fetchImpl }));
  }
  if (opts.social) {
    findings.push(...await auditSocialCards(root, { ignore: opts.ignore, baseUrl: opts.baseUrl }));
  }

  stdout.write(FORMATTERS[opts.format](findings, { onlyFailures: opts.onlyFailures }));
  return hasFailures(findings, { strict: opts.strict }) ? 1 : 0;
}

export class UsageError extends Error {}

// Gather `{ file, line, target }` for every http(s) link in Markdown/HTML files.
async function collectExternalRefs(rootDir, ignoreNames) {
  const ignore = new Set(ignoreNames);
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (ignore.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && documentKind(full)) files.push(full);
    }
  };
  await walk(rootDir);
  const rel = (abs) => path.relative(rootDir, abs).split(path.sep).join('/');
  files.sort((a, b) => (rel(a) < rel(b) ? -1 : rel(a) > rel(b) ? 1 : 0));
  const refs = [];
  for (const abs of files) {
    const source = await readFile(abs, 'utf8').catch(() => null);
    if (source === null) continue;
    const found = documentKind(abs) === 'html'
      ? parseHtml(source).refs
      : parseMarkdown(source).links.map((l) => ({ target: l.url, line: l.line }));
    for (const ref of found) {
      if (/^https?:\/\//i.test(ref.target.trim())) refs.push({ file: rel(abs), line: ref.line, target: ref.target });
    }
  }
  return refs;
}
