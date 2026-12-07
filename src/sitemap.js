// sitemap.xml parser and auditor: validates `<loc>` URLs, flags duplicates, and
// (given a `baseUrl`) maps listed URLs onto static pages under the site root.

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const SITEMAP_FILE = 'sitemap.xml';
const ROOT_ELEMENT = /<(urlset|sitemapindex)(?=[\s>\/])/;
const LOC = /<loc(?:\s[^>]*)?>([\s\S]*?)<\/loc\s*>/g;
const CDATA = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/**
 * Parse a sitemap document. `kind` is 'urlset', 'sitemapindex', or null when
 * neither root element is present. Each `<loc>` (unprefixed, so extension tags
 * such as `<image:loc>` are ignored) yields `{ loc, line }` with entities
 * decoded, CDATA unwrapped, and surrounding whitespace trimmed.
 */
export function parseSitemapXml(xml) {
  const text = String(xml ?? '').replace(/<!--[\s\S]*?(?:-->|$)/g, (s) => s.replace(/[^\n]/g, ' '));
  const kind = ROOT_ELEMENT.exec(text)?.[1] ?? null;
  const urls = [];
  let line = 1, last = 0;
  for (const m of text.matchAll(LOC)) {
    line += countNewlines(text, last, m.index);
    last = m.index;
    urls.push({ loc: decodeText(m[1]).trim(), line });
  }
  return { kind, urls };
}

/**
 * Audit `<root>/sitemap.xml`. Returns [] when the file does not exist.
 * Options: `baseUrl` — the public URL that `root` is served at; matching URLs
 * are resolved to `path`, `path/index.html`, or `path.html` under `root`.
 * Findings use `{ file, line, target, status, reason }`; status is 'broken'
 * (invalid URL or missing local page), 'warning' (duplicate), or 'ok'.
 */
export async function auditSitemap(root, options = {}) {
  const rootDir = path.resolve(root);
  let xml;
  try {
    xml = await readFile(path.join(rootDir, SITEMAP_FILE), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const { kind, urls } = parseSitemapXml(xml);
  const finding = (line, target, status, reason) => ({ file: SITEMAP_FILE, line, target, status, reason });
  if (!kind) return [finding(1, SITEMAP_FILE, 'broken', 'missing <urlset> or <sitemapindex> root element')];

  const base = options.baseUrl ? parseBase(options.baseUrl) : null;
  const seen = new Map();
  const findings = [];
  for (const { loc, line } of urls) {
    const url = parseHttpUrl(loc);
    if (!url) {
      findings.push(finding(line, loc, 'broken', loc ? 'invalid <loc> URL (must be absolute http(s)://)' : 'empty <loc>'));
      continue;
    }
    if (seen.has(loc)) {
      findings.push(finding(line, loc, 'warning', `duplicate <loc> (first listed on line ${seen.get(loc)})`));
      continue;
    }
    seen.set(loc, line);
    const rel = base ? localPath(url, base) : null;
    if (rel === null) continue;
    const page = await resolvePage(rootDir, rel);
    findings.push(page
      ? finding(line, loc, 'ok', null)
      : finding(line, loc, 'broken', `local page not found: ${rel || '/'}`));
  }
  return findings;
}

/** Element text with CDATA sections unwrapped verbatim and entities decoded outside them. */
export function decodeText(raw) {
  let out = '', last = 0;
  for (const m of raw.matchAll(CDATA)) {
    out += decodeEntities(raw.slice(last, m.index)) + m[1];
    last = m.index + m[0].length;
  }
  return out + decodeEntities(raw.slice(last));
}

/** Decode the five predefined XML entities and numeric character references. */
export function decodeEntities(s) {
  return s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] !== '#') return ENTITIES[e] ?? m;
    const cp = /x/i.test(e[1]) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
}

export function countNewlines(text, from, to) {
  let n = 0;
  for (let i = from; i < to; i++) if (text[i] === '\n') n++;
  return n;
}

/** Parse an absolute http(s) URL with a host, or return null. */
export function parseHttpUrl(value) {
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.hostname ? url : null;
  } catch {
    return null;
  }
}

/** Normalize a site base URL; throws `TypeError` when it is not absolute http(s). */
export function parseBase(baseUrl) {
  const url = parseHttpUrl(String(baseUrl).trim());
  if (!url) throw new TypeError(`baseUrl must be an absolute http(s) URL: ${baseUrl}`);
  return { origin: url.origin, prefix: url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/` };
}

/** Root-relative POSIX path for a URL under `base`, or null when it lies outside. */
export function localPath(url, base) {
  if (url.origin !== base.origin) return null;
  if (!`${url.pathname}/`.startsWith(base.prefix)) return null;
  let rel = url.pathname.slice(base.prefix.length);
  try { rel = decodeURIComponent(rel); } catch { /* keep raw */ }
  return rel;
}

/** Resolve a route to `rel`, `rel/index.html`, or `rel.html` under `rootDir`; null if absent. */
export async function resolvePage(rootDir, rel) {
  const abs = path.join(rootDir, rel);
  const inside = path.relative(rootDir, abs);
  if (inside.startsWith('..') || path.isAbsolute(inside)) return null;
  const candidates = rel === '' || rel.endsWith('/')
    ? [path.join(abs, 'index.html')]
    : [abs, path.join(abs, 'index.html'), `${abs}.html`];
  for (const candidate of candidates) {
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

export async function isFile(file) {
  return Boolean((await stat(file).catch(() => null))?.isFile());
}
