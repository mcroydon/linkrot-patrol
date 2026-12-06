// Social-card metadata auditor: checks Open Graph, Twitter Card, canonical and
// favicon tags in HTML pages. Findings use the `{ file, line, target, status,
// reason }` shape from local-check.js; only problems ('broken' / 'warning') are
// reported.

import { statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createIgnoreMatcher, toPosixRelative } from './ignore.js';
import { documentKind, publicCandidates, resolvePublicDirs } from './local-check.js';

const DEFAULT_IGNORE = ['node_modules', '.git'];
const TAG = /<([A-Za-z][A-Za-z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTR = /([^\s"'=<>\/`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const ABSOLUTE_HTTP = /^https?:\/\/[^/\s]+/i;
const REQUIRED_OG = ['og:title', 'og:description', 'og:image'];
const META_KEYS = new Set([...REQUIRED_OG, 'og:url', 'twitter:card', 'twitter:image']);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/**
 * Audit one HTML document. Options:
 * - `file`: path reported in findings (and used to resolve relative favicons on disk)
 * - `maxTitleLength` (default 70) / `maxDescriptionLength` (default 200)
 * - `baseUrl` + `rootDir`: map same-site og:image / icon URLs to files under rootDir
 *   and report missing ones as broken.
 * - `publicDir`: path or array of paths (relative to rootDir) also searched for
 *   those assets, e.g. Vite/Astro/Next.js `public/`.
 */
export function auditSocialCardHtml(html, options = {}) {
  const file = options.file ?? null;
  const maxTitle = options.maxTitleLength ?? 70;
  const maxDescription = options.maxDescriptionLength ?? 200;
  const { meta, canonical, icons, headLine } = scan(html);
  const findings = [];
  const add = (line, target, status, reason) => findings.push({ file, line, target, status, reason });

  for (const key of REQUIRED_OG) {
    const tag = meta.get(key);
    if (!tag) add(headLine, key, 'broken', `missing required ${key} meta tag`);
    else if (!tag.content) add(tag.line, key, 'broken', `${key} has empty content`);
  }
  const title = meta.get('og:title'), description = meta.get('og:description');
  if (title?.content && [...title.content].length > maxTitle) {
    add(title.line, 'og:title', 'warning', `og:title is ${[...title.content].length} characters (max ${maxTitle})`);
  }
  if (description?.content && [...description.content].length > maxDescription) {
    add(description.line, 'og:description', 'warning',
      `og:description is ${[...description.content].length} characters (max ${maxDescription})`);
  }
  for (const key of ['og:image', 'twitter:image']) {
    const tag = meta.get(key);
    if (!tag?.content) {
      if (tag && key === 'twitter:image') add(tag.line, key, 'broken', `${key} has empty content`);
      continue;
    }
    if (!ABSOLUTE_HTTP.test(tag.content)) {
      add(tag.line, tag.content, 'broken', `${key} must be an absolute http(s):// URL`);
    } else if (key === 'og:image') {
      checkOnDisk(tag.content, tag.line, key);
    }
  }
  for (const [key, tag] of [['og:url', meta.get('og:url')], ['canonical', canonical]]) {
    if (tag && !ABSOLUTE_HTTP.test(tag.content)) {
      add(tag.line, tag.content, 'warning', `${key} should be an absolute http(s):// URL`);
    }
  }
  if (!meta.get('twitter:card')) add(headLine, 'twitter:card', 'warning', 'missing twitter:card meta tag');
  else if (!meta.get('twitter:card').content) add(meta.get('twitter:card').line, 'twitter:card', 'warning', 'twitter:card has empty content');
  if (!icons.length) add(headLine, 'link[rel=icon]', 'warning', 'missing <link rel="icon"> favicon');
  for (const icon of icons) {
    if (!icon.content) add(icon.line, 'link[rel=icon]', 'broken', 'icon link has empty href');
    else checkOnDisk(icon.content, icon.line, 'icon');
  }
  return findings.sort((a, b) => a.line - b.line);

  function checkOnDisk(target, line, label) {
    const { baseUrl, rootDir } = options;
    if (!baseUrl || !rootDir || /^data:/i.test(target)) return;
    let base, url;
    try {
      base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
      url = new URL(target, new URL(file ? encodeURI(file.split(path.sep).join('/')) : '', base));
    } catch {
      return add(line, target, 'broken', `${label} is not a valid URL`);
    }
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return; // external host
    let rel;
    try { rel = decodeURIComponent(url.pathname.slice(base.pathname.length)); } catch { rel = url.pathname.slice(base.pathname.length); }
    const abs = path.join(path.resolve(rootDir), rel);
    if (statOrNull(abs)?.isFile()) return;
    const publicDirs = resolvePublicDirs(path.resolve(rootDir), options.publicDir);
    // Try the site-root path, then (for relative/root-absolute hrefs) the href as written.
    const local = !/^[A-Za-z][A-Za-z0-9+.-]*:|^\/\//.test(target) ? safeDecode(target.replace(/[?#].*$/, '')) : null;
    const candidates = [...publicCandidates(publicDirs, rel), ...(local ? publicCandidates(publicDirs, local) : [])];
    if (!candidates.some((c) => statOrNull(c)?.isFile())) add(line, target, 'broken', `${label} file not found: ${rel || '/'}`);
  }
}

/**
 * Audit every HTML file under `root`, skipping `ignore` entries (basenames or
 * root-relative paths/globs, see ignore.js; default node_modules/.git).
 */
export async function auditSocialCards(root, options = {}) {
  const rootDir = path.resolve(root);
  const ignore = createIgnoreMatcher(options.ignore ?? DEFAULT_IGNORE);
  const files = (await walk(rootDir, ignore, [])).map((abs) => path.relative(rootDir, abs).split(path.sep).join('/')).sort();
  const findings = [];
  for (const file of files) {
    const html = await readFile(path.join(rootDir, file), 'utf8');
    findings.push(...auditSocialCardHtml(html, { ...options, file, rootDir: options.rootDir ?? (options.baseUrl ? rootDir : undefined) }));
  }
  return findings;
}

function scan(source) {
  const text = String(source ?? '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, blank)
    .replace(/(<(script|style)\b(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*?)(<\/\2\s*>|$)/gi,
      (_, open, _name, body, close) => open + blank(body) + close);
  const lineAt = (offset) => text.slice(0, offset).split('\n').length;
  const meta = new Map(), icons = [];
  let canonical = null, headLine = 1;
  for (const tag of text.matchAll(TAG)) {
    const name = tag[1].toLowerCase();
    if (name === 'head') { headLine = lineAt(tag.index); continue; }
    if (name !== 'meta' && name !== 'link') continue;
    const attrs = {};
    for (const a of tag[2].matchAll(ATTR)) {
      const key = a[1].toLowerCase();
      if (!(key in attrs)) attrs[key] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '');
    }
    const line = lineAt(tag.index);
    if (name === 'meta') {
      const key = (attrs.property || attrs.name || '').trim().toLowerCase();
      if (META_KEYS.has(key) && !meta.has(key)) meta.set(key, { line, content: (attrs.content ?? '').trim() });
    } else {
      const rels = (attrs.rel ?? '').toLowerCase().split(/\s+/);
      const entry = { line, content: (attrs.href ?? '').trim() };
      if (rels.includes('canonical') && !canonical) canonical = entry;
      if (rels.includes('icon')) icons.push(entry);
    }
  }
  return { meta, canonical, icons, headLine };
}

async function walk(dir, isIgnored, out, rootDir = dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (isIgnored(toPosixRelative(rootDir, full))) continue;
    if (entry.isDirectory()) await walk(full, isIgnored, out, rootDir);
    else if (entry.isFile() && documentKind(full) === 'html') out.push(full);
  }
  return out;
}

function statOrNull(p) {
  try { return statSync(p); } catch { return null; }
}

const blank = (s) => s.replace(/[^\n]/g, ' ');

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function decodeEntities(s) {
  return s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] !== '#') return ENTITIES[e] ?? m;
    const cp = /x/i.test(e[1]) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
}
