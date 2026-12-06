// Ignore-rule matching shared by the directory walkers.
//
// - Entries without a slash (e.g. `node_modules`, `.git`, `*.draft.md`) match
//   the basename of any file or directory, at any depth.
// - Entries with a slash are repo-relative POSIX paths (e.g.
//   `apps/story/index.html`, `examples/01-*/**`, `docs/**/*.draft.md`) matched
//   against the whole path from the scanned root. A leading `./` or `/` and a
//   trailing `/` are ignored; backslashes are treated as `/`.
// - Wildcards: `*` matches within one path segment, `?` matches one non-`/`
//   character, and `**` matches any number of segments (including none, so
//   `dir/**` also matches `dir` itself and lets walkers prune it early).

import path from 'node:path';

/**
 * Build a predicate `(relPath) => boolean` for the given ignore entries.
 * `relPath` is the POSIX-style path of a file or directory relative to the root.
 */
export function createIgnoreMatcher(patterns = []) {
  const names = new Set();
  const nameGlobs = [];
  const pathGlobs = [];
  for (const raw of patterns) {
    if (typeof raw !== 'string') continue;
    const pattern = raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!pattern || pattern === '.') continue;
    const isGlob = /[*?]/.test(pattern);
    if (pattern.includes('/')) pathGlobs.push(globToRegExp(pattern));
    else if (isGlob) nameGlobs.push(globToRegExp(pattern));
    else names.add(pattern);
  }
  return (relPath) => {
    const rel = String(relPath).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
    const name = rel.slice(rel.lastIndexOf('/') + 1);
    return names.has(name) || nameGlobs.some((re) => re.test(name)) || pathGlobs.some((re) => re.test(rel));
  };
}

/** Convert a glob (`*`, `**`, `?`) into an anchored RegExp over POSIX paths. */
export function globToRegExp(glob) {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      const atStart = i === 0 || glob[i - 1] === '/';
      const atEnd = i + 2 === glob.length || glob[i + 2] === '/';
      i++;
      while (glob[i + 1] === '*') i++;
      if (atStart && glob[i + 1] === '/') { source += '(?:[^/]*/)*'; i++; }
      else if (atStart && atEnd && source.endsWith('/')) source = `${source.slice(0, -1)}(?:/.*)?`;
      else source += '.*';
    } else if (ch === '*') source += '[^/]*';
    else if (ch === '?') source += '[^/]';
    else source += ch.replace(/[\\^$.|+()[\]{}]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

/** POSIX-style path of `abs` relative to `rootDir`. */
export function toPosixRelative(rootDir, abs) {
  return path.relative(rootDir, abs).split(path.sep).join('/');
}
