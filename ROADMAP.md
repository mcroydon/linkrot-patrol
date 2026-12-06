# Roadmap — linkrot-patrol

`linkrot-patrol` is a zero-dependency Node.js ESM CLI and library for auditing Markdown files, static sites, sitemaps, and social-card metadata.

## Design Constraints (Non-Negotiable)
- **Zero runtime dependencies:** Use only Node.js standard library APIs (`node:fs`, `node:path`, `node:util`, built-in `fetch`, `node:test`).
- **Offline-deterministic tests:** All `node:test` suites must pass inside `--network none` Docker without hitting external hosts (use temp directories and injectable `fetchImpl`).
- **Small, cohesive PRs:** Keep every change tightly scoped (comfortably under 400 diff lines) and compatible with the standard `{ file, line, target, status, reason }` finding shape.

## Already Shipped
- Markdown link, image, reference-link, autolink, and GitHub heading-anchor extraction (`src/markdown.js`)
- Local relative path, asset, HTML, and `#anchor` verifier (`src/local-check.js`)
- External HTTP/HTTPS link checker with deduplication, concurrency cap, retries, and `HEAD` → `GET` fallback (`src/http-check.js`)
- Open Graph, Twitter Card, canonical, and favicon auditor (`src/social-card.js`)
- Text, JSON, and Markdown reporters (`src/report.js`)
- `.linkrotpatrol.json` config loader & merger (`src/config.js`)
- `sitemap.xml` parser & local route auditor (`src/sitemap.js`)
- Public ESM library barrel (`src/index.js`), CLI (`src/cli.js`, `bin/linkrot-patrol.js`), and `README.md`

## Next Milestones (Scout Backlog)

### 1. CI & Security-Tooling Output Formats
- **SARIF 2.1.0 reporter (`src/sarif.js` + `--format sarif`):** Emit GitHub Code Scanning / SARIF 2.1.0 JSON mapping `broken` → `error` and `warning` → `warning` with exact file URIs and 1-based line regions.
- **GitHub Actions workflow annotations (`--format github`):** Emit `::error file=...,line=...::...` and `::warning ...` lines so broken links appear inline on PR diffs.

### 2. Richer Static-Site & Link Auditing
- **HTML `<base href>` & CSS `url(...)` asset references:** Respect `<base href>` when resolving relative HTML links and check local `url(...)` references in `<style>` tags / linked `.css` stylesheets.
- **Inline ignore directives (`<!-- linkrot-ignore -->` / `<!-- linkrot-ignore-next-line -->`):** Allow authors to suppress intentional example/placeholder links in Markdown and HTML without disabling whole files.
- **External URL response caching (`--cache <file>` + `--cache-ttl <seconds>`):** Persist verified external URL results in a local JSON cache file to speed up repeat runs and avoid rate-limiting.
- **Redirect chain reporting (`--check-redirects`):** Warn when an external URL responds via permanent redirect (`301`/`308`) and report the final destination URL so docs can be updated.

### 3. Developer Experience & Self-Hosting Polish
- **Single-file / glob target support:** Allow passing individual Markdown/HTML files (e.g. `linkrot-patrol README.md docs/guide.md`) in addition to directories.
- **Summary exit diagnostics & `--quiet` flag:** Add `--quiet` (suppress output when clean) and `--max-concurrency <n>` CLI flag forwarding to `checkExternalLinks`.
- **Keep `src/index.js` and `README.md` in sync:** Whenever new modules or CLI flags land, ensure they are re-exported in `src/index.js` and documented cleanly in `README.md`.
