# Roadmap — linkrot-patrol

`linkrot-patrol` is a zero-dependency Node.js ESM CLI and library for auditing Markdown files, static sites, sitemaps, and social-card metadata.

## Design Constraints (Non-Negotiable)
- **Zero runtime dependencies:** Use only Node.js standard library APIs (`node:fs`, `node:path`, `node:util`, built-in `fetch`, `node:test`).
- **Offline-deterministic tests:** All `node:test` suites must pass inside `--network none` Docker without hitting external hosts (use temp directories and injectable `fetchImpl`).
- **Small, cohesive PRs:** Keep every change tightly scoped (comfortably under 400 diff lines) and compatible with the standard `{ file, line, target, status, reason }` finding shape.

## Already Shipped
- Markdown link, image, reference-link, autolink, and GitHub heading-anchor extraction (`src/markdown.js`)
- Local relative path, asset, HTML, and `#anchor` verifier (`src/local-check.js`)
- Path-based and glob ignore matcher (`src/ignore.js`) & Vite/static-site `--public-dir` asset resolution
- Inline ignore directives (`<!-- linkrot-ignore -->`, `linkrot-ignore-next-line`, `linkrot-ignore-start/end`) (`src/ignore-directives.js`)
- External HTTP/HTTPS link checker with deduplication, concurrency cap, retries, `HEAD` → `GET` fallback, and `--check-redirects` permanent redirect warnings (`src/http-check.js`)
- Open Graph, Twitter Card, canonical, and favicon auditor (`src/social-card.js`)
- Text, JSON, Markdown, GitHub Actions annotation (`--format github`), and SARIF 2.1.0 (`src/sarif.js`, `--format sarif`) reporters (`src/report.js`)
- `.linkrotpatrol.json` config loader & merger (`src/config.js`)
- `sitemap.xml` parser & local route auditor (`src/sitemap.js`)
- Public ESM library barrel (`src/index.js`), multi-path/single-file CLI (`src/cli.js`, `--quiet`, `--max-concurrency`), reusable GitHub Composite Action (`action.yml`), and npm package (`linkrot-patrol`)

## Next Milestones (Scout Backlog)

### 1. Richer Static-Site & Feed Auditing
- **HTML `<base href>` & CSS `url(...)` asset references:** Respect `<base href>` when resolving relative HTML links and check local `url(...)` references in `<style>` tags / linked `.css` stylesheets.
- **External URL response caching (`--cache <file>` + `--cache-ttl <seconds>`):** Persist verified external URL results in a local JSON cache file to speed up repeat runs and avoid rate-limiting.
- **RSS / Atom feed auditor (`src/feed.js` + `--feeds`):** Audit `<link>`, `<enclosure url="...">`, and entry URLs in `feed.xml` / `rss.xml` / `atom.xml` static feeds.

### 2. Developer Experience & Maintainability
- **Keep `src/index.js` and `README.md` in sync:** Whenever new modules or CLI flags land, ensure they are re-exported in `src/index.js` and documented cleanly in `README.md`.
- **CLI `--version` flag:** Print the package version from `package.json` cleanly when `--version` / `-V` is passed.
