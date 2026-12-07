// `linkrot-patrol` command-line interface: wires the local, external HTTP,
// social-card, and report modules together. `runCli` never calls
// `process.exit`, so tests can drive it in-process.

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_CACHE_TTL_SECONDS, loadCache, saveCache } from './cache.js';
import { loadConfig, mergeConfig } from './config.js';
import { checkExternalLinks, isExternalTarget } from './http-check.js';
import { toPosixRelative } from './ignore.js';
import {
  checkLocalLinks, documentKind, expandTargets, parseCss, parseHtml, resolveAgainstBase, resolvePublicDirs, withoutIgnored,
} from './local-check.js';
import { parseMarkdown } from './markdown.js';
import { formatGithub, formatJson, formatMarkdown, formatText, hasFailures } from './report.js';
import { formatSarif } from './sarif.js';
import { auditFeeds } from './feed.js';
import { auditSitemap } from './sitemap.js';
import { auditSocialCards } from './social-card.js';

const DEFAULT_IGNORE = ['node_modules', '.git'];
const FORMATTERS = {
  text: formatText, json: formatJson, markdown: formatMarkdown, github: formatGithub, sarif: formatSarif,
};

export const USAGE = `Usage: linkrot-patrol [path...] [options]

Check Markdown, HTML, and CSS files for broken links. Each path is a directory
(walked recursively) or a single .md/.html/.css file; default ".". With one
directory, paths are relative to it ([dir] below); otherwise to the cwd.
Example: linkrot-patrol README.md docs/guide.md --offline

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
  --check-fragments              Fetch external HTML pages and warn when a link's
                                 #fragment matches no id or <a name> anchor
  --cache <file>                 Cache ok/warning external URL results in a JSON
                                 file (relative to [dir]); ignored with --offline
  --cache-ttl <seconds>          Cache entry lifetime, a positive integer
                                 (default: 86400)
  --quiet                        Print nothing when there are no failures
  --ignore <pattern>             File/directory name, or path/glob relative to
                                 [dir] (e.g. apps/story/index.html, docs/**),
                                 to skip (repeatable)
  --ignore-url <pattern>         Skip external URLs containing <pattern> (repeatable)
  --accept-status <code>         Treat this final HTTP status (100-999, e.g. 403 or
                                 999) as ok for external links (repeatable)
  --sitemap                      Audit <dir>/sitemap.xml (local pages checked with --base-url)
  --feeds                        Audit RSS/Atom feeds (<dir>/feed.xml, rss.xml, atom.xml,
                                 index.xml); URLs under --base-url must exist locally
  --config <path>                Config file (default: <dir>/.linkrotpatrol.json if present);
                                 explicit command-line flags override config values
  -h, --help                     Show this help
  -V, --version                  Print the version and exit

Exit codes: 0 clean, 1 broken links (or warnings with --strict), 2 invalid usage or config.
`;

// CLI flag name -> option key, for flags whose explicit use overrides config.
const FLAG_KEYS = {
  format: 'format', offline: 'offline', social: 'social', 'base-url': 'baseUrl',
  'only-failures': 'onlyFailures', strict: 'strict', timeout: 'timeoutMs', 'public-dir': 'publicDir',
  'max-concurrency': 'maxConcurrency', 'check-redirects': 'checkRedirects', feeds: 'feeds',
  'check-fragments': 'checkFragments',
  cache: 'cache', 'cache-ttl': 'cacheTtl', 'accept-status': 'acceptStatus',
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
  'check-fragments': { type: 'boolean', default: false },
  cache: { type: 'string' },
  'cache-ttl': { type: 'string' },
  quiet: { type: 'boolean', default: false },
  ignore: { type: 'string', multiple: true, default: [] },
  'ignore-url': { type: 'string', multiple: true, default: [] },
  'accept-status': { type: 'string', multiple: true },
  sitemap: { type: 'boolean', default: false },
  feeds: { type: 'boolean', default: false },
  config: { type: 'string' },
  help: { type: 'boolean', short: 'h', default: false },
  version: { type: 'boolean', short: 'V', default: false },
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
  if (!Object.hasOwn(FORMATTERS, values.format)) {
    throw new UsageError(`invalid --format "${values.format}" (expected text, json, markdown, github, or sarif)`);
  }
  const timeoutMs = positiveInt(values.timeout, '--timeout', 'a positive number of milliseconds');
  const maxConcurrency = positiveInt(values['max-concurrency'], '--max-concurrency', 'a positive integer');
  if (values.cache !== undefined && values.cache.trim() === '') throw new UsageError('--cache requires a path');
  const cacheTtl = positiveInt(values['cache-ttl'], '--cache-ttl', 'a positive integer number of seconds')
    ?? DEFAULT_CACHE_TTL_SECONDS;
  const acceptStatus = values['accept-status']?.map((raw) => {
    const n = Number(raw);
    if (!/^\d+$/.test(raw.trim()) || n < 100 || n > 999) {
      throw new UsageError(`invalid --accept-status "${raw}" (expected an integer HTTP status from 100 to 999)`);
    }
    return n;
  });
  const baseUrl = values['base-url'];
  if (baseUrl !== undefined && !isHttpUrl(baseUrl)) throw new UsageError(`invalid --base-url "${baseUrl}"`);
  const targets = positionals.length ? positionals : ['.'];
  return {
    dir: targets[0],
    targets,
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
    checkFragments: values['check-fragments'],
    cache: values.cache,
    cacheTtl,
    quiet: values.quiet,
    ignore: [...DEFAULT_IGNORE, ...values.ignore],
    ignorePatterns: values['ignore-url'],
    acceptStatus,
    sitemap: values.sitemap,
    feeds: values.feeds,
    config: values.config,
    explicit,
    help: values.help,
    version: values.version,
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
 * `fetchImpl` (passed to the HTTP checker), and `now` (clock in epoch ms, for
 * the response cache). Resolves to an exit code.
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
  if (opts.version) {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    stdout.write(`${pkg.version}\n`);
    return 0;
  }
  const cwd = io.cwd ?? process.cwd();
  const targets = [];
  for (const target of opts.targets) {
    const abs = path.resolve(cwd, target);
    const info = await stat(abs).catch(() => null);
    if (!info) {
      stderr.write(`linkrot-patrol: no such file or directory: ${target}\n`);
      return 2;
    }
    if (!info.isDirectory() && !(info.isFile() && documentKind(abs))) {
      stderr.write(`linkrot-patrol: unsupported file type: ${target}\n`);
      return 2;
    }
    targets.push({ abs, isDir: info.isDirectory() });
  }
  // A lone directory target stays the project root; otherwise paths are relative to cwd.
  const loneDir = targets.length === 1 && targets[0].isDir;
  const root = loneDir ? targets[0].abs : cwd;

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

  const files = loneDir ? undefined : await expandTargets(root, targets.map((t) => t.abs), { ignore: opts.ignore });
  const findings = await checkLocalLinks(root, { ignore: opts.ignore, publicDir: opts.publicDir, files });
  // The response cache is only touched when external checks actually run.
  const now = typeof io.now === 'function' ? io.now : Date.now;
  const cacheFile = !opts.offline && opts.cache ? path.resolve(root, opts.cache) : null;
  const cache = cacheFile ? await loadCache(cacheFile, { now: now(), ttlSeconds: opts.cacheTtl }) : undefined;
  const httpOptions = {
    timeoutMs: opts.timeoutMs, concurrency: opts.maxConcurrency, ignorePatterns: opts.ignorePatterns,
    checkRedirects: opts.checkRedirects, checkFragments: opts.checkFragments, acceptStatus: opts.acceptStatus,
    fetchImpl: io.fetchImpl, cache, now,
  };
  if (!opts.offline) {
    const refs = await collectExternalRefs(root, opts.ignore, files);
    findings.push(...await checkExternalLinks(refs, httpOptions));
  }
  // Social-card, sitemap, and feed audits only run on directory targets; their
  // findings are re-rooted so `file` stays relative to the project root.
  const publicDir = resolvePublicDirs(root, opts.publicDir);
  const feedRefs = [];
  for (const dir of new Set(targets.filter((t) => t.isDir).map((t) => t.abs))) {
    const reroot = (f) => (dir === root ? f : { ...f, file: toPosixRelative(root, path.join(dir, f.file)) });
    const audits = [];
    if (opts.social) audits.push(...await auditSocialCards(dir, { ignore: opts.ignore, baseUrl: opts.baseUrl, publicDir }));
    if (opts.sitemap) audits.push(...await auditSitemap(dir, { baseUrl: opts.baseUrl }));
    if (opts.feeds) {
      const externalRefs = [];
      audits.push(...await auditFeeds(dir, { baseUrl: opts.baseUrl, publicDir, externalRefs }));
      feedRefs.push(...externalRefs.map(reroot));
    }
    findings.push(...audits.map(reroot));
  }
  if (!opts.offline && feedRefs.length) findings.push(...await checkExternalLinks(feedRefs, httpOptions));
  if (cacheFile) {
    try {
      await saveCache(cacheFile, cache);
    } catch (err) {
      stderr.write(`linkrot-patrol: could not write cache ${cacheFile}: ${err.message}\n`);
    }
  }

  const failed = hasFailures(findings, { strict: opts.strict });
  if (opts.quiet && !failed) return 0;
  stdout.write(FORMATTERS[opts.format](findings, { onlyFailures: opts.onlyFailures }));
  return failed ? 1 : 0;
}

export class UsageError extends Error {}

// Gather `{ file, line, target }` for every http(s) or protocol-relative (`//host/path`) link in Markdown/HTML files
// under `rootDir`, or only in `files` (absolute paths) when given.
async function collectExternalRefs(rootDir, ignoreNames, files) {
  const rel = (abs) => toPosixRelative(rootDir, abs);
  const refs = [];
  for (const abs of await expandTargets(rootDir, files ?? [rootDir], { ignore: ignoreNames })) {
    const source = await readFile(abs, 'utf8').catch(() => null);
    if (source === null) continue;
    const kind = documentKind(abs);
    const html = kind === 'html' ? parseHtml(source) : null;
    // Inline ignore directives do not apply to standalone CSS stylesheets.
    const found = kind === 'css'
      ? parseCss(source)
      : withoutIgnored(html ? html.refs : parseMarkdown(source).links.map((l) => ({ target: l.url, line: l.line })), source, kind);
    for (const ref of found) {
      // Relative HTML refs under an absolute http(s) <base href> become external URLs.
      const target = html ? resolveAgainstBase(ref.target, html.base) : ref.target;
      if (isExternalTarget(target)) refs.push({ file: rel(abs), line: ref.line, target });
    }
  }
  return refs;
}
