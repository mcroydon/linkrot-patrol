// Inline ignore directives: HTML comments that suppress link checks on specific
// lines of a Markdown or HTML document. Zero dependencies.
//
//   <!-- linkrot-ignore -->             same line
//   <!-- linkrot-ignore-next-line -->   next non-blank line
//   <!-- linkrot-ignore-start -->       every line through the matching
//   <!-- linkrot-ignore-end -->         end directive (or EOF), inclusive

const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const CODE_SPAN = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;
const DIRECTIVE = /<!--\s*linkrot-ignore(?:-(next-line|start|end))?\s*-->/gi;
const blank = (s) => s.replace(/[^\n]/g, ' ');

/**
 * Blank out fenced code blocks and code spans in Markdown, preserving line
 * numbering (lines are re-joined with `\n`; a leading BOM is dropped).
 */
export function maskMarkdownCode(source) {
  let fence = null;
  return String(source).replace(/^﻿/, '').split(/\r\n|\r|\n/).map((line) => {
    if (fence) {
      const t = line.trim();
      if (t.length >= fence.len && t === fence.ch.repeat(t.length)) fence = null;
      return '';
    }
    const open = FENCE_OPEN.exec(line);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { ch: open[1][0], len: open[1].length };
      return '';
    }
    return line.replace(CODE_SPAN, blank);
  }).join('\n');
}

/**
 * 1-based line numbers whose link references should be suppressed.
 * `kind` is 'markdown' (directives inside code are ignored) or 'html'.
 */
export function ignoredLines(source, kind) {
  let text = String(source ?? '').replace(/^﻿/, '');
  if (kind === 'markdown') text = maskMarkdownCode(text);
  const out = new Set();
  let inBlock = false, pendingNext = false;
  text.split(/\r\n|\r|\n/).forEach((line, i) => {
    const n = i + 1;
    if (inBlock) out.add(n);
    if (pendingNext && line.trim() !== '') {
      out.add(n);
      pendingNext = false;
    }
    for (const [, variant] of line.matchAll(DIRECTIVE)) {
      const v = variant?.toLowerCase();
      if (v === 'next-line') pendingNext = true;
      else if (v === 'end') inBlock = false;
      else {
        out.add(n);
        if (v === 'start') inBlock = true;
      }
    }
  });
  return out;
}
