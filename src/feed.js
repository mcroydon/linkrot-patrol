// RSS 2.0 / Atom feed parser and auditor: validates the URLs a feed publishes
// (links, permalink guids, enclosures) and, given a `baseUrl`, maps those under
// the site onto static files under the site root.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { toPosixRelative } from './ignore.js';
import { publicCandidates, resolvePublicDirs } from './local-check.js';
import {
  countNewlines, decodeEntities, decodeText, isFile, localPath, parseBase, parseHttpUrl, resolvePage,
} from './sitemap.js';

const FEED_FILES = ['feed.xml', 'rss.xml', 'atom.xml', 'index.xml'];
const FIRST_ELEMENT = /<([A-Za-z_][\w.:-]*)/; // `<?xml?>` and `<!DOCTYPE>` never match
const RSS_TAG = /<(link|enclosure|guid)(?=[\s/>])([^>]*)>/g;
const ATOM_LINK = /<link(?=[\s/>])([^>]*)>/g;
const ATTR = /([^\s=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const blank = (s) => s.replace(/[^\n]/g, ' ');

/**
 * Parse an RSS 2.0 or Atom document into `{ kind, urls }`. `kind` is 'rss',
 * 'atom', or 'unknown' (no urls). Each URL is `{ url, line, source }` with
 * `source` 'link', 'guid', or 'enclosure'. RSS: `<link>` text, `<enclosure url>`,
 * and `<guid>` text unless `isPermaLink` is set to anything but "true". Atom:
 * `<link href>` whose `rel` (default "alternate") is alternate or enclosure.
 */
export function parseFeedXml(xml) {
  const text = String(xml ?? '').replace(/<!--[\s\S]*?(?:-->|$)/g, blank);
  // Blank CDATA too so markup inside it is never mistaken for elements.
  const masked = text.replace(/<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/g, blank);
  const root = FIRST_ELEMENT.exec(masked)?.[1];
  const kind = root === 'rss' ? 'rss' : root === 'feed' ? 'atom' : 'unknown';
  const urls = [];
  let line = 1, last = 0;
  const add = (index, url, source) => {
    line += countNewlines(masked, last, index);
    last = index;
    urls.push({ url: url.trim(), line, source });
  };
  if (kind === 'rss') {
    for (const m of masked.matchAll(RSS_TAG)) {
      const [whole, name, raw] = m;
      const attrs = parseAttrs(raw);
      if (name === 'enclosure') {
        if (attrs.url !== undefined) add(m.index, attrs.url, 'enclosure');
      } else if (!(name === 'guid' && attrs.isPermaLink !== undefined && attrs.isPermaLink.trim() !== 'true')
        && !raw.trimEnd().endsWith('/')) {
        const start = m.index + whole.length;
        const close = new RegExp(`</${name}\\s*>`, 'g');
        close.lastIndex = start;
        const end = close.exec(masked);
        if (end) add(m.index, decodeText(text.slice(start, end.index)), name);
      }
    }
  } else if (kind === 'atom') {
    for (const m of masked.matchAll(ATOM_LINK)) {
      const attrs = parseAttrs(m[1]);
      const rel = attrs.rel?.trim().toLowerCase() || 'alternate';
      if (attrs.href !== undefined && (rel === 'alternate' || rel === 'enclosure')) {
        add(m.index, attrs.href, rel === 'enclosure' ? 'enclosure' : 'link');
      }
    }
  }
  return { kind, urls };
}

/**
 * Audit `feed.xml`, `rss.xml`, `atom.xml`, and `index.xml` under `root` (or
 * exactly `options.files`, relative to `root`). Options: `baseUrl` maps URLs
 * under it to local pages (enclosures may also live in `publicDir`);
 * `externalRefs` receives `{ file, line, target }` for other http(s) URLs.
 * Findings are `{ file, line, target, status, reason }`.
 */
export async function auditFeeds(root, options = {}) {
  const rootDir = path.resolve(root);
  const base = options.baseUrl ? parseBase(options.baseUrl) : null;
  const publicDirs = resolvePublicDirs(rootDir, options.publicDir);
  const explicit = options.files != null;
  const findings = [];
  for (const name of explicit ? [options.files].flat() : FEED_FILES) {
    const abs = path.resolve(rootDir, name);
    const file = toPosixRelative(rootDir, abs);
    const finding = (line, target, status, reason) => findings.push({ file, line, target, status, reason });
    let xml;
    try {
      xml = await readFile(abs, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'EISDIR') throw err;
      if (explicit) finding(1, file, 'broken', 'feed file not found');
      continue;
    }
    const { kind, urls } = parseFeedXml(xml);
    if (kind === 'unknown') {
      finding(1, file, 'warning', 'not an RSS or Atom feed (root element is neither <rss> nor <feed>)');
      continue;
    }
    for (const { url: target, line, source } of urls) {
      if (target && !/^[a-z][a-z\d+.-]*:/i.test(target)) {
        finding(line, target, 'warning', 'relative URL in feed (feed readers need absolute URLs)');
        continue;
      }
      const url = parseHttpUrl(target);
      if (!url) {
        finding(line, target, 'broken', target ? 'invalid feed URL (must be absolute http(s)://)' : `empty ${source} URL`);
        continue;
      }
      const rel = base ? localPath(url, base) : null;
      if (rel === null) {
        options.externalRefs?.push({ file, line, target });
        continue;
      }
      let found = await resolvePage(rootDir, rel);
      if (!found && source === 'enclosure') {
        for (const candidate of publicCandidates(publicDirs, rel)) if (!found && await isFile(candidate)) found = candidate;
      }
      if (found) finding(line, target, 'ok', null);
      else finding(line, target, 'broken', `local file not found: ${rel || '/'}`);
    }
  }
  return findings;
}

function parseAttrs(raw) {
  const attrs = Object.create(null);
  for (const m of raw.matchAll(ATTR)) attrs[m[1]] = decodeEntities(m[2] ?? m[3]);
  return attrs;
}
