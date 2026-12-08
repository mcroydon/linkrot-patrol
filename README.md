# linkrot-patrol

Markdown, static-site, and social-card link auditor. Zero runtime dependencies; requires Node.js 20+.

- [CLI usage](#cli-usage)
  - [Options](#options)
  - [Exit codes](#exit-codes)
  - [Output formats](#output-formats)
- [GitHub Action](#github-action)
- [Library usage (ESM)](#library-usage-esm)
- [Development](#development)

## What it checks

- **Local links** in Markdown and HTML files: relative paths, images and assets,
  and `#anchor` fragments (GitHub-style heading slugs plus HTML `id` / `<a name>`).
  HTML pages also have their CSS `url(...)` / `@import` references checked, both in
  `<style>` blocks and in `style="..."` attributes (`data:` URIs are skipped). Pages
  also honor `<base href>`: a base starting with `/` resolves against the site root,
  any other relative base resolves against the page's own directory, and with an
  absolute `http(s)` base, relative refs are checked as external URLs.
  Local paths are matched case-sensitively, like production web hosts, so
  `./Docs/Guide.md` pointing at `docs/guide.md` is broken even on macOS/Windows.
  GitHub line fragments on links to source files (`src/cli.js#L42`, `lib/a.py#L10-L20`)
  are checked against the file's line count; other fragments on non-document files are skipped.
- **Standalone `.css` stylesheets**: `url(...)` and `@import` references resolve
  relative to the stylesheet's own directory (root-relative `/...` refs resolve
  against the site root, then `--public-dir`). Comments and `data:` URIs are skipped.
- Markdown reference links (`[text][label]`) whose label has no definition.
- **External links** (`http://` / `https://`) via the built-in `fetch`, with
  de-duplication, bounded concurrency, timeouts, and retries. Retries on 429/503
  honor a `Retry-After` header (seconds or HTTP-date, capped at 30s); a link that
  is still rate limited (HTTP 429) after the last retry is reported as skipped,
  not broken. Protocol-relative links (`//cdn.example.com/lib.js`) are checked as
  `https://` URLs and reported as written.
- **Social cards** (opt-in): Open Graph, Twitter Card, canonical, and favicon tags in HTML pages.

## CLI usage

```sh
npx linkrot-patrol [path...] [options]   # no install needed
npm install --save-dev linkrot-patrol    # or pin it in your project
```

Each `path` is a directory (walked recursively) or a single Markdown/HTML/CSS file;
it defaults to the current directory. With a single directory, that directory
is the project root (`dir` below). With files or several paths, the current
directory is the root: config is loaded from it and reported `file` paths are
relative to it. Only the given documents are scanned, but their links still
resolve against the whole tree (anchors in other files, `index.html`,
`--public-dir`). `--social`, `--sitemap`, and `--feeds` only run on directory targets.
Examples:

```sh
linkrot-patrol docs --offline              # local links only
linkrot-patrol README.md docs/guide.md --offline   # just these files (e.g. in a pre-commit hook)
linkrot-patrol site --social --base-url https://example.com
linkrot-patrol . --format markdown --only-failures > report.md
linkrot-patrol . --offline --public-dir public   # Vite/Astro/Next.js: /favicon.svg -> public/favicon.svg
```

### Options

| Flag | Description |
| --- | --- |
| `--format <text\|json\|markdown\|github\|sarif>` | Output format (default: `text`); `github` emits GitHub Actions `::error`/`::warning` annotations, `sarif` emits a SARIF 2.1.0 log for code scanning |
| `--offline` | Skip external HTTP checks |
| `--social` | Audit Open Graph / Twitter Card / favicon tags |
| `--base-url <url>` | Site base URL for resolving social-card assets to local files |
| `--public-dir <dir>` | Static asset directory (relative to `dir`) that is copied to the site root at build time, such as `public/` in Vite, Astro, or Next.js; repeatable. Local links and social-card assets missing at their direct location are looked up here (leading `./` or `/` stripped; `..` cannot escape it). Config key: `publicDir` (string or array) |
| `--only-failures` | Hide `ok` entries from text/markdown output |
| `--strict` | Treat warnings as failures |
| `--timeout <ms>` | Per-request HTTP timeout (default: `10000`) |
| `--max-concurrency <n>` | Maximum simultaneous HTTP requests, a positive integer (default: `5`). Config key: `maxConcurrency` |
| `--check-redirects` | Follow redirects hop by hop (up to 10). A link that ends `ok` after any permanent (`301`/`308`) redirect becomes a `warning` reporting the final URL, so outdated links can be updated before they rot; temporary redirects stay `ok`. A redirect without a `Location` header or a chain longer than 10 hops is `broken`. Combine with `--strict` to fail on permanent redirects. Config key: `checkRedirects` |
| `--check-fragments` | Verify `#fragment`s on external links. After a URL passes as `ok` or `warning`, its page is fetched once with `GET`; when the response is HTML (`text/html` or `application/xhtml+xml`), a fragment that matches no `id` or `<a name>` (also trying its percent-decoded form and GitHub's `user-content-` prefix) makes the link a `warning` with reason `fragment "#x" not found`. Empty fragments, `#top`, and SPA routes (`#!…`, `#/…`) are skipped; non-HTML pages and fetch failures keep the original result. Fragment results are never cached. Combine with `--strict` to fail on missing fragments. Config key: `checkFragments` |
| `--cache <file>` | Persist external URL results in a JSON cache file (resolved relative to `dir`) so repeat runs skip URLs checked recently. Only `ok` and `warning` results are cached; `broken` and `skipped` links are always re-checked. Results with and without `--check-redirects` are cached separately. The file is written atomically after external checks finish; a missing, corrupt, or incompatible file is treated as empty. Ignored entirely (never read or written) with `--offline`. Config key: `cache` |
| `--cache-ttl <seconds>` | How long cache entries stay valid, a positive integer (default: `86400`, one day); expired entries are dropped and re-fetched. Config key: `cacheTtl` |
| `--quiet` | Print nothing (and exit `0`) when there are no failures; failures are reported as usual |
| `--ignore <pattern>` | File/directory to skip; repeatable (`node_modules` and `.git` are always skipped). A bare name (`dist`) matches at any depth; an entry with a `/` is a path relative to `[dir]` (`apps/story/index.html`) and may use `*`, `?`, and `**` globs (`examples/01-*/**`, `docs/**/*.draft.md`) |
| `--ignore-url <pattern>` | Skip external URLs containing `<pattern>`; repeatable. Config key: `ignorePatterns` |
| `--accept-status <code>` | Treat an external link whose final HTTP status is `<code>` (an integer from 100 to 999) as `ok` with reason `accepted status <code>`, e.g. `403` for bot protection or `999` for LinkedIn; repeatable. Unlike `--ignore-url`, the URL is still fetched, so network errors and other statuses are still reported. Accepted statuses are never retried; with `--check-redirects` they apply only to the final non-redirect response. Config key: `acceptStatus` (array of integers, e.g. `[403, 999]`); an explicit flag replaces the config value |
| `--sitemap` | Audit `<dir>/sitemap.xml` (local pages are checked with `--base-url`) |
| `--feeds` | Audit RSS 2.0 / Atom feeds at `<dir>/feed.xml`, `rss.xml`, `atom.xml`, and `index.xml`: channel/item `<link>`s, permalink `<guid>`s, and enclosures (RSS), or `alternate`/`enclosure` `<link href>`s (Atom). Invalid URLs are `broken`; relative URLs are `warning` (feed readers need absolute URLs); a file whose root is neither `<rss>` nor `<feed>` is a `warning`. With `--base-url`, URLs under it must map to a local page (`page`, `page/index.html`, `page.html`; enclosures are also looked up in `--public-dir`); other http(s) URLs are checked over HTTP unless `--offline`. Config key: `feeds` |
| `--config <path>` | Config file (default: `<dir>/.linkrotpatrol.json` if present); explicit command-line flags override config values |
| `-h`, `--help` | Show help |
| `-V`, `--version` | Print the version and exit |

### Inline ignore directives

To suppress intentional placeholder or example links without ignoring the whole
file, add an HTML comment to a Markdown or HTML document (whitespace-tolerant,
case-insensitive). Suppressed links are neither reported nor fetched.

```md
[example](./does-not-exist.md) <!-- linkrot-ignore -->

<!-- linkrot-ignore-next-line -->
[placeholder](https://example.invalid/)

<!-- linkrot-ignore-start -->
Every link from the start line through the end line is skipped.
<!-- linkrot-ignore-end -->
```

- `linkrot-ignore` suppresses links on the same line.
- `linkrot-ignore-next-line` suppresses links on the next non-blank line.
- `linkrot-ignore-start` / `linkrot-ignore-end` suppress every line in between,
  inclusive; an unclosed start runs to the end of the file.

In Markdown, directives inside fenced code blocks or code spans have no effect.
Directives do not apply to standalone `.css` stylesheets; use `--ignore` to skip one.
`ignoredLines(source, kind)` exposes the same logic to library users, returning a
`Set` of suppressed 1-based line numbers.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | No broken links |
| `1` | Broken links found (or warnings, with `--strict`) |
| `2` | Invalid usage: unknown flag, bad option value, a missing path, or a file that is not Markdown/HTML/CSS |

### Output formats

Every finding has the shape `{ file, line, target, status, reason }`, where
`status` is `ok`, `broken`, `warning`, or `skipped` (could not be verified).

- `text` (default): findings grouped by file, followed by a summary line.
- `json`: `{ "summary": { total, ok, broken, warning, skipped }, "findings": [...] }`.
- `markdown`: a GitHub-flavored table, suitable for PR comments.
- `github`: GitHub Actions workflow commands, so broken links show up inline on
  PR diffs. Each `broken` finding becomes
  `::error file=<file>,line=<line>,title=Broken link::<target>: <reason>` and each
  `warning` becomes `::warning ...` (`ok`/`skipped` findings are omitted),
  followed by the plain summary line. For example, in a workflow step:
  `npx linkrot-patrol docs --offline --format github`.
- `sarif`: a SARIF 2.1.0 log for GitHub Code Scanning and other SARIF tools.
  `broken` findings become `error` results (rule `linkrot/broken-link`) and
  `warning` findings become `warning` results (rule `linkrot/link-warning`);
  `ok`/`skipped` findings are omitted. File URIs are relative to `%SRCROOT%`.
  For example: `npx linkrot-patrol . --offline --format sarif > linkrot.sarif`.

## GitHub Action

The repository root is a composite action ([`action.yml`](action.yml)) that runs
the bundled CLI with no install step, using the runner's Node.js (20+; add
`actions/setup-node` first if your runner's Node is older). It defaults to
`--format github --only-failures`, so broken links appear as inline PR annotations,
and the step fails when the CLI exits non-zero.

```yaml
- uses: actions/checkout@v4
- uses: mcroydon/linkrot-patrol@main   # or pin a release tag / commit SHA
  with:
    path: docs
    offline: true
    strict: true
    ignore: drafts, examples/**
```

| Input | Default | Maps to |
| --- | --- | --- |
| `path` | `.` | Positional paths (whitespace-separated) |
| `format` | `github` | `--format` |
| `offline`, `social`, `sitemap`, `strict` | `false` | `--offline`, `--social`, `--sitemap`, `--strict` |
| `only-failures` | `true` | `--only-failures` |
| `feeds`, `check-redirects` | `false` | `--feeds`, `--check-redirects` |
| `base-url`, `public-dir`, `config` | | `--base-url`, `--public-dir`, `--config` |
| `cache`, `cache-ttl`, `max-concurrency` | | `--cache`, `--cache-ttl`, `--max-concurrency` (omitted when empty) |
| `ignore` | | `--ignore`, once per comma-separated entry |
| `ignore-url` | | `--ignore-url`, once per comma-separated entry |
| `accept-status` | | `--accept-status`, once per comma- or newline-separated status code (e.g. `403, 999`) |
| `args` | | Extra flags, split on whitespace (e.g. `--timeout 5000 --quiet`) |

Boolean inputs are enabled only by the (case-insensitive) value `true`. Inputs are
passed to the script through environment variables, never interpolated into it.

The action writes its report to the step log. To upload SARIF to code scanning,
run the CLI in a `run:` step so you can redirect the output to a file:
`npx linkrot-patrol . --offline --format sarif > linkrot.sarif`.

## Library usage (ESM)

The package is ESM-only; the entrypoint is [`src/index.js`](src/index.js).

```js
import { checkLocalLinks, checkExternalLinks, formatText, hasFailures } from 'linkrot-patrol';

const findings = await checkLocalLinks('docs', { ignore: ['node_modules', '.git', 'drafts'] });
findings.push(...await checkExternalLinks(
  [{ file: 'README.md', line: 1, target: 'https://example.com/' }],
  { timeoutMs: 5000 },
));
process.stdout.write(formatText(findings, { onlyFailures: true }));
process.exitCode = hasFailures(findings, { strict: true }) ? 1 : 0;
```

Exports:

| Module | Exports |
| --- | --- |
| Markdown parsing | `parseMarkdown`, `extractLinks`, `extractHeadings`, `slugify`, `createSlugger` |
| Local links | `checkLocalLinks`, `parseHtml`, `documentKind` |
| Inline ignore directives | `ignoredLines` |
| External links | `checkExternalLinks` |
| Cache | `loadCache`, `saveCache` |
| Social cards | `auditSocialCards`, `auditSocialCardHtml` |
| Sitemaps | `parseSitemapXml`, `auditSitemap` |
| Feeds | `parseFeedXml`, `auditFeeds` (pass `externalRefs: []` to collect off-site URLs for `checkExternalLinks`) |
| Reports | `formatText`, `formatJson`, `formatMarkdown`, `formatGithub`, `formatSarif`, `summarizeFindings`, `hasFailures` |
| CLI | `runCli(argv, io)` (resolves to an exit code, never calls `process.exit`), `parseCliArgs`, `UsageError`, `USAGE` |

## Development

```sh
npm test
node bin/linkrot-patrol.js . --offline --strict
```

The CLI wrapper lives in [`bin/linkrot-patrol.js`](bin/linkrot-patrol.js); contributor
guidelines are in [AGENTS.md](AGENTS.md).
