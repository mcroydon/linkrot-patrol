// Zero-dependency Markdown link and heading-anchor extractor.
// A pragmatic line-oriented parser (not full CommonMark): fenced code, code
// spans, escapes, inline/reference links and images, autolinks, ATX/setext
// headings, and GitHub-style heading slugs.

const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const DEF = /^ {0,3}\[((?:[^\]\\]|\\.)+)\]:[ \t]*(?:<([^<>]*)>|(\S+))(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const THEMATIC = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const LIST_OR_QUOTE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)|^ {0,3}>/;
const AUTOLINK = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/;
const EMAIL = /^<([A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/;
const ESCAPABLE = /\\([!-\/:-@\[-`{-~])/g;
// Private-use sentinels for heading rendering, plus the byte-order mark and NBSP.
const [US, OPEN, CLOSE, BOM, NBSP] = [0xe000, 0xe001, 0xe002, 0xfeff, 0xa0].map((c) => String.fromCharCode(c));
const CODE_RE = new RegExp(`${OPEN}(\\d+)${CLOSE}`, 'g');
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: NBSP };

/** Lowercase, strip punctuation, and hyphenate spaces (GitHub anchor rules). */
export function slugify(text) {
  return String(text).toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
}

/** Stateful slugger that suffixes duplicates with -1, -2, ... like GitHub. */
export function createSlugger() {
  let seen = new Map();
  const slug = (text) => {
    const base = slugify(text);
    let result = base;
    for (let n = seen.get(base); seen.has(result); seen.set(base, ++n)) result = `${base}-${n + 1}`;
    seen.set(result, 0);
    return result;
  };
  return { slug, reset: () => void (seen = new Map()) };
}

/**
 * Parse Markdown into { links, definitions, headings, undefinedReferences }, each
 * with 1-based `line`. `undefinedReferences` lists full `[text][label]` and
 * collapsed `[text][]` references (links or images) whose normalized label has
 * no definition, as `{ label, text, line, column }`; shortcut `[text]` is not reported.
 */
export function parseMarkdown(source) {
  const raw = String(source ?? '');
  const lines = (raw.startsWith(BOM) ? raw.slice(1) : raw).split(/\r\n|\r|\n/);
  const definitions = [], headings = [], scan = [], defs = new Map();
  const slugger = createSlugger();
  let fence = null, para = [];
  const addHeading = (level, rawText, line) => {
    const text = rawText.trim();
    headings.push({ level, text, slug: slugger.slug(headingPlainText(text)), line });
  };

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    if (fence) {
      const t = line.trim();
      if (t.length >= fence.len && t === fence.ch.repeat(t.length)) fence = null;
      return;
    }
    const open = FENCE_OPEN.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) return void ((fence = { ch: open[1][0], len: open[1].length }), (para = []));
    if (!line.trim()) return void (para = []);
    const def = DEF.exec(line);
    if (def && !def[1].startsWith('^')) { // `[^n]:` is a GFM footnote, not a link definition
      const label = normalizeLabel(def[1]);
      const url = def[2] ?? unescapeUrl(def[3]);
      definitions.push({ label, url, line: lineNo });
      if (!defs.has(label)) defs.set(label, { url, line: lineNo });
      return void (para = []);
    }
    const atx = ATX.exec(line);
    const setext = !atx && para.length && SETEXT.exec(line);
    if (atx) addHeading(atx[1].length, (atx[2] || '').replace(/(?:^|[ \t]+)#+$/, ''), lineNo);
    if (setext) {
      addHeading(setext[1][0] === '=' ? 1 : 2, para.map((p) => p.text.trim()).join(' '), para[0].line);
      return void (para = []);
    }
    if (atx || THEMATIC.test(line) || LIST_OR_QUOTE.test(line)) para = [];
    else para.push({ text: line, line: lineNo });
    scan.push(idx);
  });

  const links = [], undefinedReferences = [];
  for (const idx of scan) scanInline(lines[idx], idx + 1, 0, defs, links, undefinedReferences);
  links.sort((a, b) => a.line - b.line || a.column - b.column);
  undefinedReferences.sort((a, b) => a.line - b.line || a.column - b.column);
  // Non-enumerable so the established `{ links, definitions, headings }` shape
  // (and deep-equality checks against it) is unchanged.
  return Object.defineProperty({ links, definitions, headings }, 'undefinedReferences', { value: undefinedReferences });
}

export const extractLinks = (source) => parseMarkdown(source).links;
export const extractHeadings = (source) => parseMarkdown(source).headings;

const normalizeLabel = (label) => label.trim().replace(/\s+/g, ' ').toLowerCase();
const unescapeUrl = (url) => url.replace(ESCAPABLE, '$1');

// Index just past the code span starting at `i`, or past the backtick run if unmatched.
function skipCodeSpan(text, i) {
  let j = i;
  while (text[j] === '`') j++;
  for (let k = j; k < text.length;) {
    if (text[k] !== '`') { k++; continue; }
    let m = k;
    while (text[m] === '`') m++;
    if (m - k === j - i) return m;
    k = m;
  }
  return j;
}

function findClosingBracket(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === '`') i = skipCodeSpan(text, i) - 1;
    else if (c === '[') depth++;
    else if (c === ']' && --depth === 0) return i;
  }
  return -1;
}

// Parses `(dest "title")` starting at the `(`; returns { url, end } or null.
function parseParenTarget(text, start) {
  const n = text.length;
  const skipWs = (i) => { while (text[i] === ' ' || text[i] === '\t') i++; return i; };
  let i = skipWs(start + 1), url;
  if (text[i] === '<') {
    let j = i + 1;
    while (j < n && text[j] !== '>' && text[j] !== '<') j += text[j] === '\\' ? 2 : 1;
    if (text[j] !== '>') return null;
    url = text.slice(i + 1, j);
    i = j + 1;
  } else {
    const s = i;
    let depth = 0;
    for (; i < n; i++) {
      const c = text[i];
      if (c === '\\') i++;
      else if (c === ' ' || c === '\t') break;
      else if (c === '(') depth++;
      else if (c === ')' && depth-- === 0) break;
    }
    if (depth > 0) return null;
    url = text.slice(s, Math.min(i, n));
  }
  i = skipWs(i);
  if (text[i] === '"' || text[i] === "'" || text[i] === '(') {
    const closeCh = text[i] === '(' ? ')' : text[i];
    let j = i + 1;
    while (j < n && text[j] !== closeCh) j += text[j] === '\\' ? 2 : 1;
    if (j >= n) return null;
    i = skipWs(j + 1);
  }
  return text[i] === ')' ? { url: unescapeUrl(url), end: i + 1 } : null;
}

function resolveTarget(text, open, close, defs) {
  const target = text[close + 1] === '(' && parseParenTarget(text, close + 1);
  if (target) return target;
  let label = text.slice(open + 1, close), end = close + 1, explicit = false;
  if (text[close + 1] === '[') {
    const c2 = findClosingBracket(text, close + 1);
    if (c2 !== -1) {
      const id = text.slice(close + 2, c2);
      if (id.trim()) label = id; // `[text][]` (collapsed) falls back to the text
      end = c2 + 1;
      explicit = true;
    }
  }
  const key = normalizeLabel(label);
  const def = defs.get(key);
  if (def) return { url: def.url, end, reference: key, definitionLine: def.line };
  // Only full/collapsed forms are reported; `^`-prefixed labels are GFM footnotes.
  return explicit && key && !key.startsWith('^') ? { missing: key, end } : null;
}

function scanInline(text, line, offset, defs, out, undef) {
  let undefUntil = 0; // brackets inside an already-reported undefined reference are not re-reported
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '`') { i = skipCodeSpan(text, i); continue; }
    if (c === '<') {
      const auto = AUTOLINK.exec(text.slice(i));
      const m = auto || EMAIL.exec(text.slice(i));
      if (m) {
        out.push({ type: 'autolink', text: m[1], url: auto ? m[1] : `mailto:${m[1]}`, line, column: offset + i + 1 });
        i += m[0].length;
        continue;
      }
    }
    const image = c === '!' && text[i + 1] === '[';
    if (c === '[' || image) {
      const open = image ? i + 1 : i;
      const close = findClosingBracket(text, open);
      const target = close === -1 ? null : resolveTarget(text, open, close, defs);
      if (target?.missing) {
        if (i >= undefUntil) {
          undef.push({ label: target.missing, text: text.slice(open + 1, close), line, column: offset + i + 1 });
          undefUntil = target.end;
        }
      } else if (target) {
        const inner = text.slice(open + 1, close);
        const type = image ? 'image' : target.reference ? 'reference' : 'inline';
        const link = { type, text: inner, url: target.url, line, column: offset + i + 1 };
        if (target.reference) Object.assign(link, { reference: target.reference, definitionLine: target.definitionLine });
        out.push(link);
        if (!image) scanInline(inner, line, offset + open + 1, defs, out, undef); // badges: [![img](src)](href)
        i = target.end;
        continue;
      }
    }
    i++;
  }
}

// Render heading Markdown to the plain text GitHub derives anchors from.
// Code spans are swapped for placeholders so their contents stay literal.
function headingPlainText(raw) {
  const codes = [];
  let s = '';
  for (let i = 0; i < raw.length;) {
    if (raw[i] === '\\') { s += raw.slice(i, i + 2); i += 2; continue; }
    if (raw[i] !== '`') { s += raw[i++]; continue; }
    let j = i;
    while (raw[j] === '`') j++;
    const end = skipCodeSpan(raw, i);
    let code = raw.slice(j, end - (j - i));
    if (code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
    s += end === j ? raw.slice(i, j) : OPEN + (codes.push(code) - 1) + CLOSE;
    i = end;
  }
  return s
    .replace(ESCAPABLE, (_, ch) => (ch === '_' ? US : ch === '-' ? '-' : ''))
    .replace(/!\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])/g, '')
    .replace(/\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, '$1')
    .replace(/<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/g, '$1')
    .replace(/<\/?[A-Za-z][^>]*>/g, '')
    .replace(/(^|[^\p{L}\p{N}_])_+/gu, '$1') // emphasis underscores; intraword ones are kept
    .replace(/_+(?=[^\p{L}\p{N}_]|$)/gu, '')
    .replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
      if (e[0] !== '#') return ENTITIES[e] ?? m;
      const cp = /x/i.test(e[1]) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replaceAll(US, '_')
    .replace(CODE_RE, (_, n) => codes[Number(n)]);
}
