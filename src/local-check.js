// Local link verifier: walks a directory of Markdown and HTML files and checks
// relative file paths, local image/asset references, and `#anchor` fragments
// (Markdown heading slugs plus HTML `id`/`<a name>` attributes).

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createIgnoreMatcher, toPosixRelative } from './ignore.js';
import { ignoredLines, maskMarkdownCode } from './ignore-directives.js';
import { parseMarkdown } from './markdown.js';

const MARKDOWN_EXT = new Set(['.md', '.markdown', '.mdown', '.mkd']);
const HTML_EXT = new Set(['.html', '.htm', '.xhtml']);
const CSS_EXT = new Set(['.css']);
const DIRECTORY_INDEXES = ['index.html', 'index.htm', 'index.md', 'README.md'];
const DEFAULT_IGNORE = ['node_modules', '.git'];
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const TAG = /<([A-Za-z][A-Za-z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTR = /([^\s"'=<>\/`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const LINK_ATTRS = new Set(['href', 'src', 'srcset', 'poster']);
// GitHub source-line fragments: #L10, #L10-L20, optionally with column suffixes (#L3C2-L4C7).
const LINE_FRAGMENT = /^L(\d+)(?:C\d+)?(?:-L(\d+)(?:C\d+)?)?$/;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** 'markdown' | 'html' | 'css' | null, based on the file extension. */
export function documentKind(file) {
  const ext = path.extname(file).toLowerCase();
  if (MARKDOWN_EXT.has(ext)) return 'markdown';
  if (HTML_EXT.has(ext)) return 'html';
  return CSS_EXT.has(ext) ? 'css' : null;
}

/**
 * Check every Markdown/HTML/CSS file under `root`. CSS `url(...)` / `@import`
 * targets in standalone stylesheets resolve relative to the stylesheet itself.
 * Options: `ignore` (basenames, or root-relative paths/globs such as
 * `apps/story/index.html` or `docs/**` — see ignore.js; default node_modules/.git),
 * `extensions` (fallback extensions for extension-less links, e.g. ['.html']),
 * `publicDir` (path or array of paths, relative to `root`, searched for local
 * targets that do not exist at their direct location — e.g. Vite's `public/`),
 * `files` (absolute document paths: scan only these for links instead of
 * walking `root`; targets still resolve against the whole filesystem).
 * Returns findings `{ file, line, target, status, reason }` where status is
 * 'ok', 'broken', or 'skipped' (anchor could not be verified). External URLs
 * (any scheme, or protocol-relative `//host`) are not reported here; the HTTP
 * checker handles http(s) and protocol-relative ones.
 */
export async function checkLocalLinks(root, options = {}) {
  const rootDir = path.resolve(root);
  const extensions = options.extensions ?? [];
  const publicDirs = resolvePublicDirs(rootDir, options.publicDir);
  const files = await expandTargets(rootDir, options.files ?? [rootDir], { ignore: options.ignore });
  const cache = new Map();
  const load = (abs) => cache.get(abs) ?? cache.set(abs, loadDocument(abs)).get(abs);
  const lineCounts = new Map(); // source files linked with `#L<n>` fragments, read at most once
  const lineCount = (abs) => lineCounts.get(abs) ?? lineCounts.set(abs, countFileLines(abs)).get(abs);
  // `_readdir` is an internal test hook (not a user-facing option).
  const listDir = createDirLister(options._readdir ?? readdir);
  const findings = [];
  for (const abs of files) {
    const doc = await load(abs);
    for (const ref of doc.refs) {
      const result = await checkReference(ref.target, abs, { rootDir, extensions, load, lineCount, listDir, publicDirs, base: doc.base });
      if (result) findings.push({ file: relative(rootDir, abs), line: ref.line, target: ref.target, ...result });
    }
    // Markdown reference links whose label has no definition (no network needed).
    for (const p of doc.problems ?? []) findings.push({ file: relative(rootDir, abs), ...p });
  }
  return findings;
}

/**
 * Extract link references, anchor ids, and the document `<base href>` from HTML
 * source. Refs include CSS `url(...)` / `@import` targets found in `<style>`
 * bodies and `style="..."` attributes. `base` is the decoded href of the first
 * `<base>` tag that has one (null when absent).
 */
export function parseHtml(source) {
  const styleRefs = []; // { target, offset }, collected before style bodies are blanked
  const text = String(source ?? '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, blank)
    .replace(/(<(script|style)\b(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*?)(<\/\2\s*>|$)/gi,
      (_, open, name, body, close, offset) => {
        if (name.toLowerCase() === 'style') {
          for (const ref of cssRefs(body, (s) => s)) styleRefs.push({ target: ref.target, offset: offset + open.length + ref.offset });
        }
        return open + blank(body) + close;
      });
  const position = positionFinder(text);
  const found = styleRefs.slice(), ids = new Set();
  let base = null;
  for (const tag of text.matchAll(TAG)) {
    const name = tag[1].toLowerCase();
    const attrsStart = tag.index + 1 + tag[1].length;
    for (const attr of tag[2].matchAll(ATTR)) {
      const attrName = attr[1].toLowerCase();
      const rawValue = attr[2] ?? attr[3] ?? attr[4];
      if (rawValue === undefined) continue;
      if (name === 'base') {
        if (attrName === 'href' && base === null) base = decodeEntities(rawValue).trim();
        continue;
      }
      if (attrName === 'style') {
        const valueStart = attrsStart + attr.index + attr[0].length - rawValue.length - (attr[4] === undefined ? 1 : 0);
        for (const ref of cssRefs(rawValue, decodeEntities)) found.push({ target: ref.target, offset: valueStart + ref.offset });
        continue;
      }
      const value = decodeEntities(rawValue);
      if (attrName === 'id' || (attrName === 'name' && name === 'a')) {
        if (value) ids.add(value);
        continue;
      }
      if (!LINK_ATTRS.has(attrName)) continue;
      const offset = attrsStart + attr.index;
      const targets = attrName === 'srcset' ? value.split(',').map((c) => c.trim().split(/\s+/)[0]) : [value.trim()];
      for (const target of targets) if (target) found.push({ target, offset });
    }
  }
  const refs = found.sort((a, b) => a.offset - b.offset).map(({ target, offset }) => ({ target, ...position(offset) }));
  return { refs, ids, base: base || null };
}

/**
 * Extract `url(...)` / `@import` references from a standalone CSS stylesheet,
 * as `{ target, line, column }` (1-based) in source order.
 */
export function parseCss(source) {
  const text = String(source ?? '');
  const position = positionFinder(text);
  return cssRefs(text, (s) => s).map(({ target, offset }) => ({ target, ...position(offset) }));
}

/** Returns a function mapping a character offset in `text` to a 1-based `{ line, column }`. */
function positionFinder(text) {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') lineStarts.push(i + 1);
  return (offset) => {
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return { line: lo + 1, column: offset - lineStarts[lo] + 1 };
  };
}

const CSS_REF = /(?<![\w-])url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]*))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;

/**
 * `url(...)` and `@import "..."` targets in CSS text, with offsets relative to
 * `css`. CSS comments are ignored; `decode` is applied to each raw target
 * (entity decoding for attribute values). Empty targets and `data:` URIs are skipped.
 */
function cssRefs(css, decode) {
  const masked = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, blank);
  const out = [];
  for (const m of masked.matchAll(CSS_REF)) {
    let target = decode(m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim();
    const quoted = /^(["'])(.*)\1$/s.exec(target); // e.g. url(&quot;x.png&quot;) in an attribute
    if (quoted) target = quoted[2].trim();
    if (!target || /^data:/i.test(target)) continue;
    out.push({ target, offset: m.index });
  }
  return out;
}

/**
 * Resolve an HTML `target` against an absolute http(s) `base` (from `<base href>`).
 * Returns the resolved absolute URL for relative refs, or `target` unchanged when
 * there is no external base or the ref is absolute, protocol-relative, or fragment-only.
 */
export function resolveAgainstBase(target, base) {
  const raw = String(target).trim();
  if (!isExternalBase(base) || !isBaseRelative(raw)) return target;
  try { return new URL(raw, base.trim()).href; } catch { return target; }
}

const isExternalBase = (base) => typeof base === 'string' && /^https?:\/\//i.test(base.trim());
const isBaseRelative = (raw) => raw !== '' && !SCHEME.test(raw) && !raw.startsWith('//') && !raw.startsWith('#');

/** Directory that relative refs resolve against for a local `<base href>`, or null when none applies. */
function localBaseDir(base, sourceAbs, rootDir) {
  if (typeof base !== 'string' || !base.trim()) return null;
  const raw = base.trim();
  if (SCHEME.test(raw) || raw.startsWith('//') || raw.startsWith('#')) return null;
  const decoded = safeDecode(raw.replace(/[?#].*$/, ''));
  if (!decoded) return null;
  const dir = decoded.endsWith('/') ? decoded : decoded.slice(0, decoded.lastIndexOf('/') + 1);
  return decoded.startsWith('/') ? path.join(rootDir, dir) : path.resolve(path.dirname(sourceAbs), dir || '.');
}

/**
 * Expand file/directory `targets` (resolved against `root`) into a de-duplicated
 * list of absolute document paths sorted by root-relative POSIX path. Directories
 * are walked with the `ignore` matcher (paths relative to `root`); files are kept as given.
 */
export async function expandTargets(root, targets, options = {}) {
  const rootDir = path.resolve(root);
  const ignore = createIgnoreMatcher(options.ignore ?? DEFAULT_IGNORE);
  const out = [];
  for (const target of targets) {
    const abs = path.resolve(rootDir, target);
    if ((await statOrNull(abs))?.isDirectory()) await walk(abs, ignore, out, rootDir);
    else out.push(abs);
  }
  return [...new Set(out)].sort((a, b) => compare(relative(rootDir, a), relative(rootDir, b)));
}

async function walk(dir, isIgnored, out, rootDir = dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (isIgnored(toPosixRelative(rootDir, full))) continue;
    if (entry.isDirectory()) await walk(full, isIgnored, out, rootDir);
    else if (entry.isFile() && documentKind(full)) out.push(full);
  }
  return out;
}

async function loadDocument(abs) {
  const kind = documentKind(abs);
  const source = await readFile(abs, 'utf8').catch(() => null);
  if (source === null) return { kind, refs: [], anchors: new Set(), unreadable: true };
  // Inline ignore directives are HTML comments, so they do not apply to CSS.
  if (kind === 'css') return { kind, refs: parseCss(source), anchors: new Set(), base: null };
  if (kind === 'html') {
    const { refs, ids, base } = parseHtml(source);
    return { kind, refs: withoutIgnored(refs, source, kind), anchors: ids, base };
  }
  const md = parseMarkdown(source);
  const html = parseHtml(maskMarkdownCode(source));
  const refs = [...md.links.map((l) => ({ target: l.url, line: l.line, column: l.column })), ...html.refs]
    .sort((a, b) => a.line - b.line || a.column - b.column);
  const problems = md.undefinedReferences.map(({ label, line }) => ({
    line, target: `[${label}]`, status: 'broken', reason: `undefined reference label "${label}"`,
  }));
  return {
    kind, refs: withoutIgnored(refs, source, kind), problems: withoutIgnored(problems, source, kind),
    anchors: new Set([...md.headings.map((h) => h.slug), ...html.ids]),
  };
}

/** Drop refs on lines suppressed by inline `linkrot-ignore` directives. */
export function withoutIgnored(refs, source, kind) {
  const skip = ignoredLines(source, kind);
  return skip.size ? refs.filter((r) => !skip.has(r.line)) : refs;
}

/** Normalize a `publicDir` option (string, string[], or undefined) to absolute paths under `rootDir`. */
export function resolvePublicDirs(rootDir, publicDir) {
  const dirs = publicDir === undefined || publicDir === null ? [] : [publicDir].flat();
  return dirs.filter((d) => typeof d === 'string' && d.trim() !== '').map((d) => path.resolve(rootDir, d));
}

/**
 * Candidate absolute paths for a decoded local `target` inside each public
 * directory: leading `./` and `/` are stripped, and candidates that would
 * escape their public directory (via `..`) are dropped.
 */
export function publicCandidates(publicDirs, target) {
  const stripped = String(target).replace(/^(?:\.\/|\/)+/, '');
  if (!stripped) return [];
  const out = [];
  for (const dir of publicDirs) {
    const candidate = path.resolve(dir, stripped);
    const rel = path.relative(dir, candidate);
    if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) out.push(candidate);
  }
  return out;
}

// `base` is the HTML document's `<base href>` (null for Markdown or when absent).
async function checkReference(rawTarget, sourceAbs, { rootDir, extensions, load, lineCount, listDir, publicDirs = [], base = null }) {
  const raw = rawTarget.trim();
  if (!raw || SCHEME.test(raw) || raw.startsWith('//')) return null;
  // Relative refs under an external base are external URLs (see resolveAgainstBase).
  if (isExternalBase(base) && isBaseRelative(raw)) return null;
  const baseDir = localBaseDir(base, sourceAbs, rootDir);
  const hash = raw.indexOf('#');
  const fragment = hash === -1 ? null : raw.slice(hash + 1);
  const pathPart = (hash === -1 ? raw : raw.slice(0, hash)).replace(/\?.*$/, '');
  if (!pathPart && fragment === null) return null; // bare `?query` refers to the same page

  let resolved;
  if (!pathPart) {
    resolved = { file: sourceAbs };
  } else {
    const decoded = safeDecode(pathPart);
    const abs = decoded.startsWith('/') ? path.join(rootDir, decoded) : path.resolve(baseDir ?? path.dirname(sourceAbs), decoded);
    const trailingSlash = decoded.endsWith('/');
    // [path as written, directory below which segment case is verified]
    const tries = [[abs, rootDir], ...publicCandidates(publicDirs, decoded)
      .map((c) => [c, publicDirs.find((d) => isInside(path.relative(d, c)))])];
    let written, under;
    for (const [candidate, dir] of tries) {
      resolved = await resolveFile(candidate, extensions, trailingSlash);
      if (resolved) { [written, under] = [candidate, dir]; break; }
    }
    if (!resolved) {
      for (const [candidate, dir] of tries) {
        const hint = await suggestCase(candidate, dir, extensions, trailingSlash, listDir);
        if (hint) return broken(`file not found: ${relative(rootDir, abs)} (did you mean ${relative(rootDir, hint)}?)`);
      }
      return broken(`file not found: ${relative(rootDir, abs)}`);
    }
    // Case-insensitive filesystems (macOS, Windows) resolve wrong-case paths that 404 on production hosts.
    const actual = await realCase(resolved.file, under, listDir);
    if (actual) return broken(`case mismatch: link uses ${relative(rootDir, written)} but file is ${relative(rootDir, actual)}`);
  }
  if (fragment === null || fragment === '') return ok();

  const docFile = resolved.directory ? resolved.index : resolved.file;
  if (!docFile) return skipped('cannot verify anchor in a directory without an index document');
  const kind = documentKind(docFile);
  const decodedFragment = safeDecode(fragment);
  if (!kind || kind === 'css') {
    const range = LINE_FRAGMENT.exec(decodedFragment);
    if (!range || !lineCount) return skipped(`anchors are not verified in ${path.extname(docFile) || 'extension-less'} files`);
    const count = await lineCount(docFile);
    if (count === null) return skipped(`could not read ${relative(rootDir, docFile)}`);
    return checkLineRange(Number(range[1]), Number(range[2] ?? range[1]), count, relative(rootDir, docFile));
  }
  const doc = await load(docFile);
  if (doc.unreadable) return skipped(`could not read ${relative(rootDir, docFile)}`);
  if (doc.anchors.has(fragment) || doc.anchors.has(decodedFragment)) return ok();
  if (kind === 'html' && decodedFragment.toLowerCase() === 'top') return ok(); // HTML spec: scroll to top
  return broken(`anchor #${fragment} not found in ${relative(rootDir, docFile)}`);
}

/** Line count of `text`: a trailing newline does not add a line; empty text has 0 lines. */
export function countLines(text) {
  if (text === '') return 0;
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
}

/** Number of lines in the file at `abs`, or null when it cannot be read. */
async function countFileLines(abs) {
  const text = await readFile(abs, 'utf8').catch(() => null);
  return text === null ? null : countLines(text);
}

/** Verify a `#L<start>-L<end>` range against a file with `count` lines (`rel` names it in reasons). */
function checkLineRange(start, end, count, rel) {
  if (end < start) return broken(`invalid line range #L${start}-L${end}`);
  const bad = start === 0 || start > count ? start : end > count ? end : null;
  return bad === null ? ok() : broken(`line L${bad} out of range: ${rel} has ${count} lines`);
}

// `path.resolve` drops trailing slashes, so `trailingSlash` records that the link demanded a directory.
async function resolveFile(abs, extensions, trailingSlash) {
  const info = await statOrNull(abs);
  if (info?.isFile()) return trailingSlash ? null : { file: abs };
  if (info?.isDirectory()) {
    for (const index of DIRECTORY_INDEXES.map((name) => path.join(abs, name))) {
      if ((await statOrNull(index))?.isFile()) return { file: abs, directory: true, index };
    }
    return { file: abs, directory: true, index: null };
  }
  for (const ext of trailingSlash ? [] : extensions) {
    if ((await statOrNull(abs + ext))?.isFile()) return { file: abs + ext };
  }
  return null;
}

/**
 * Memoized directory lister: each directory is read at most once. Resolves to
 * the entry names, or null when the directory cannot be read.
 */
export function createDirLister(readdirFn = readdir) {
  const memo = new Map();
  const read = (dir) => Promise.resolve().then(() => readdirFn(dir)).then((names) => names.map(String), () => null);
  return (dir) => memo.get(dir) ?? memo.set(dir, read(dir)).get(dir);
}

/** The entry in `names` equal to `seg`, else its sole case-insensitive match, else null. */
function pickCase(names, seg) {
  if (!names) return null;
  if (names.includes(seg)) return seg;
  const folded = names.filter((n) => n.toLowerCase() === seg.toLowerCase());
  return folded.length === 1 ? folded[0] : null;
}

/**
 * Real on-disk spelling of the existing path `abs`, when some segment below
 * `base` matches its directory entry only case-insensitively; otherwise null.
 */
async function realCase(abs, base, listDir) {
  const rel = path.relative(base, abs);
  if (!isInside(rel)) return null;
  let real = base, changed = false;
  for (const seg of rel.split(path.sep)) {
    const name = pickCase(await listDir(real), seg);
    if (!name) return null;
    changed ||= name !== seg;
    real = path.join(real, name);
  }
  return changed ? real : null;
}

/**
 * For an unresolved `abs`, the single file or directory below `base` that it
 * matches case-insensitively (with extension fallback), or null.
 */
async function suggestCase(abs, base, extensions, trailingSlash, listDir) {
  const rel = path.relative(base, abs);
  if (!isInside(rel)) return null;
  const segs = rel.split(path.sep);
  const last = segs.pop().toLowerCase();
  let dir = base;
  for (const seg of segs) {
    const name = pickCase(await listDir(dir), seg);
    if (!name) return null;
    dir = path.join(dir, name);
  }
  const wanted = new Set([last, ...(trailingSlash ? [] : extensions.map((ext) => (last + ext).toLowerCase()))]);
  const hits = [];
  for (const name of (await listDir(dir)) ?? []) {
    if (!wanted.has(name.toLowerCase())) continue;
    const info = await statOrNull(path.join(dir, name));
    if (info?.isDirectory() || (info?.isFile() && !trailingSlash)) hits.push(path.join(dir, name));
  }
  return hits.length === 1 ? hits[0] : null;
}

const isInside = (rel) => rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
const statOrNull = (p) => stat(p).catch(() => null);
const ok = () => ({ status: 'ok', reason: null });
const broken = (reason) => ({ status: 'broken', reason });
const skipped = (reason) => ({ status: 'skipped', reason });
const blank = (s) => s.replace(/[^\n]/g, ' ');
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const relative = (rootDir, abs) => path.relative(rootDir, abs).split(path.sep).join('/');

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
