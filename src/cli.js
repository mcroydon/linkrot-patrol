// `linkrot-patrol` command-line interface: wires the local, external HTTP,
// social-card, and report modules together. `runCli` never calls
// `process.exit`, so tests can drive it in-process.

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, mergeConfig } from './config.js';
import { checkExternalLinks } from './http-check.js';
import { createIgnoreMatcher, toPosixRelative } from './ignore.js';
import { checkLocalLinks, documentKind, parseHtml, withoutIgnored } from './local-check.js';
import { parseMarkdown } from './markdown.js';
import { formatGithub, formatJson, formatMarkdown, formatText, hasFailures } from './report.js';
import { formatSarif } from './sarif.js';
import { auditSitemap } from './sitemap.js';
import { auditSocialCards } from './social-card.js';

const DEFAULT_IGNORE = ['node_modules', '.git'];
const FORMATTERS = {
  text: formatText, json: formatJson, markdown: formatMarkdown, github: formatGithub, sarif: formatSarif,
};

export const USAGE = `Usage: linkrot-patrol [dir] [options]

Check Markdown and HTML files under [dir] (default ".") for broken links.

Options:
  --format <text|json|markdown|github|sarif>
                                 Output format (default: text); github emits
                                 GitHub Actions ::error/::warning annotations,
                                 sarif emits a SARIF 2.1.0 log for code scanning
  --offline                      Skip external HTTP checks
  --social                       Audit Open Graph / Twitter Card / favicon tags
  --base-url <url>               Site base URL for resolving social-card assets
  --public-dir <dir>             Static asset directory copied to the site root
                                 (e.g. Vite's public/), relative to [dir];
                                 searched when a local path is missing (repeatable)
  --only-failures                Hide ok entries from text/markdown output
  --strict                       Treat warnings as failures
  --timeout <ms>                 Per-request HTTP timeout (default: 10000)
  --max-concurrency <n>          Maximum simultaneous HTTP requests (default: 5)
  --check-redirects              Follow redirects hop by hop; warn on permanent
                                 (301/308) redirects and report the final URL
  --quiet                        Print nothing when there are no failures
  --ignore<pattern>             File/directory name, or path/glob relative to
                                 [dir] (e.g. apps/story/index.html, docs/**),
                                 to skip (repeatable)
  --ignore-url <pattern>         Skip external URLs containing <pattern> (repeatable)
  --sitemap                      Audit <dir>/sitemap.xml (local pages checked with --base-url)
  --config <path>                Config file (default: <dir>/.linkrotpatrol.json if present);
                                 explicit command-line flags override config values
  -h, --help                     Show this help

Exit codes: 0 clean, 1 broken links (or warnings with --strict), 2 invalid usage or config.
`;

// CLI flag name -> option key, for flags whose explicit use overrides config.
const FLAG_KEYS = {
  format: 'format', offline: 'offline', social: 'social', 'base-url': 'baseUrl',
  'only-failures': 'onlyFailures', strict: 'strict', timeout: 'timeoutMs', 'public-dir': 'publicDir',
  'max-concurrency': 'maxConcurrency', 'check-redirects': 'checkRedirects',
};

const OPTIONS = {
  format: { type: 'string', default: 'text' },
  offline: { type: 'boolean', default: false },
  social: { type: 'boolean', default: false },
  'base-url': { type: 'string' },
  'public-dir': { type: 'string', multiple: true },
  'only-failures': { type: 'boolean', default: false },
  strict: { type: 'boolean', default: false },
  timeout: { type: 'string' },
  'max-concurrency': { type: 'string' },
  'check-redirects': { type: 'boolean', default: false },
  quiet: { type: 'boolean', default: false },
  ignore: { type: 'string', multiple: true, default: [] },
  'ignore-url': { type: 'string', multiple: true, default: [] },
  sitemap: { type: 'boolean', default: false },
  config: { type: 'string' },
  help: { type: 'boolean', short: 'h', default: false },
};

/** Parse argv (without node/script) into options, throwing `UsageError` on bad input. */
export function parseCliArgs(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true, tokens: true });
  } catch (err) {
    throw new UsageError(err.message);
  }
  const { values, positionals, tokens } = parsed;
  const explicit = new Set();
  for (const tok of tokens) {
    if (tok.kind === 'option' && Object.hasOwn(FLAG_KEYS, tok.name)) explicit.add(FLAG_KEYS[tok.name]);
  }
  if (values.config !== undefined && values.config.trim() === '') throw new UsageError('--config requires a path');
  if (values['public-dir']?.some((d) => d.trim() === '')) throw new UsageError('--public-dir requires a path');
  if (positionals.length > 1) throw new UsageError(`expected at most one directory, got ${positionals.length}`);
  if (!Object.hasOwn(FORMATTERS, values.format)) {
    throw new UsageError(`invalid --format "${values.format}" (expected text, json, markdown, github, or sarif)`);
  }
  const timeoutMs = positiveInt(values.timeout, '--timeout', 'a positive number of milliseconds');
  const maxConcurrency = positiveInt(values['max-concurrency'], '--max-concurrency', 'a positive integer');
  const baseUrl = values['base-url'];
  if (baseUrl !== undefined && !isHttpUrl(baseUrl)) throw new UsageError(`invalid --base-url "${baseUrl}"`);
  return {
    dir: positionals[0] ?? '.',
    format: values.format,
    offline: values.offline,
    social: values.social,
    baseUrl,
    publicDir: values['public-dir'],
    onlyFailures: values['only-failures'],
    strict: values.strict,
    timeoutMs,
    maxConcurrency,
    checkRedirects: values['check-redirects'],
    quiet: values.quiet,
    ignore: [...DEFAULT_IGNORE, ...values.ignore],
    ignorePatterns: values['ignore-url'],
    sitemap: values.sitemap,
    config: values.config,
    explicit,
    help: values.help,
  };
}

// Parse an optional flag value as a positive integer, or throw `UsageError`.
function positiveInt(raw, flag, expected) {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || !(n > 0)) throw new UsageError(`invalid ${flag} "${raw}" (expected ${expected})`);
  return n;
}

function isHttpUrl(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  return /^https?:$/.test(url.protocol);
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
  const cwd = io.cwd ?? process.cwd();
  const root = path.resolve(cwd, opts.dir);
  const info = await stat(root).catch(() => null);
  if (!info?.isDirectory()) {
    stderr.write(`linkrot-patrol: not a directory: ${opts.dir}\n`);
    return 2;
  }

  try {
    const fileConfig = await loadConfig(root, opts.config === undefined ? undefined : path.resolve(cwd, opts.config));
    opts = mergeConfig(fileConfig, opts, opts.explicit);
  } catch (err) {
    stderr.write(`linkrot-patrol: invalid config: ${err.message}\n`);
    return 2;
  }
  if (opts.baseUrl !== undefined && !isHttpUrl(opts.baseUrl)) {
    stderr.write(`linkrot-patrol: invalid config: baseUrl must be an absolute http(s) URL, got "${opts.baseUrl}"\n`);
    return 2;
  }

  const findings = await checkLocalLinks(root, { ignore: opts.ignore, publicDir: opts.publicDir });
  if (!opts.offline) {
    const refs = await collectExternalRefs(root, opts.ignore);
    findings.push(...await checkExternalLinks(refs, {
      timeoutMs: opts.timeoutMs, concurrency: opts.maxConcurrency, ignorePatterns: opts.ignorePatterns,
      checkRedirects: opts.checkRedirects, fetchImpl: io.fetchImpl,
    }));
  }
  if (opts.social) {
    findings.push(...await auditSocialCards(root, { ignore: opts.ignore, baseUrl: opts.baseUrl, publicDir: opts.publicDir }));
  }
  if (opts.sitemap) {
    findings.push(...await auditSitemap(root, { baseUrl: opts.baseUrl }));
  }

  const failed = hasFailures(findings, { strict: opts.strict });
  if (opts.quiet && !failed) return 0;
  stdout.write(FORMATTERS[opts.format](findings, { onlyFailures: opts.onlyFailures }));
  return failed ? 1 : 0;
}

export class UsageError extends Error {}

// Gather `{ file, line, target }` for every http(s) link in Markdown/HTML files.
async function collectExternalRefs(rootDir, ignoreNames) {
  const isIgnored = createIgnoreMatcher(ignoreNames);
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (isIgnored(toPosixRelative(rootDir, full))) continue;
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
    const kind = documentKind(abs);
    const found = kind === 'html'
      ? parseHtml(source).refs
      : parseMarkdown(source).links.map((l) => ({ target: l.url, line: l.line }));
    for (const ref of withoutIgnored(found, source, kind)) {
      if (/^https?:\/\//i.test(ref.target.trim())) refs.push({ file: rel(abs), line: ref.line, target: ref.target });
    }
  }
  return refs;
}
