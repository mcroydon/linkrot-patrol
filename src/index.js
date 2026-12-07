// Public library entrypoint for `linkrot-patrol` (`import ... from 'linkrot-patrol'`).

export { parseMarkdown, extractLinks, extractHeadings, slugify, createSlugger } from './markdown.js';
export { checkLocalLinks, parseHtml, documentKind } from './local-check.js';
export { ignoredLines } from './ignore-directives.js';
export { checkExternalLinks } from './http-check.js';
export { loadCache, saveCache } from './cache.js';
export { auditSocialCards, auditSocialCardHtml } from './social-card.js';
export { parseSitemapXml, auditSitemap } from './sitemap.js';
export { parseFeedXml, auditFeeds } from './feed.js';
export { formatText, formatJson, formatMarkdown, formatGithub, summarizeFindings, hasFailures } from './report.js';
export { formatSarif } from './sarif.js';
export { runCli, parseCliArgs, UsageError, USAGE } from './cli.js';
