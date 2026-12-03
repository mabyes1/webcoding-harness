const IGNORE_CASE = process.platform === 'win32';
const compiled = new Map<string, RegExp>();

/**
 * Does `relativePath` (forward slashes) match any of the glob patterns?
 *
 * A path matches when either rule does, as in the reference implementation
 * (Python's `fnmatch` or `PurePath.match`):
 *
 * - Path-style: a pattern without `/` is matched against the file name, at any depth (`*.md`); one
 *   with `/` against the end of the path (`src/*.ts` matches `src/a.ts` and `packages/x/src/a.ts`).
 *   Here `*` and `?` stay inside one name, `**` spans directories, `[abc]` and `{a,b}` work as usual.
 * - fnmatch-style: the whole path against the pattern, where `*` also crosses `/`, so `src/*.ts`
 *   matches `src/deep/a.ts` too.
 */
export function matchesAnyGlob(relativePath: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => globToRegExp(pattern).test(relativePath) || fnmatchToRegExp(pattern).test(relativePath));
}

const compiledFnmatch = new Map<string, RegExp>();

/** Python's `fnmatch`: `*` is anything (slashes included), `?` one character, `[seq]` a class; anchored at both ends. */
function fnmatchToRegExp(pattern: string): RegExp {
  const cached = compiledFnmatch.get(pattern);
  if (cached) return cached;
  const normalized = pattern.replace(/\\/g, '/');
  let out = '';
  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index]!;
    if (char === '*') out += '.*';
    else if (char === '?') out += '.';
    else if (char === '[' && normalized.indexOf(']', index + 2) !== -1) {
      const close = normalized.indexOf(']', index + 2);
      const body = normalized.slice(index + 1, close).replace(/\\/g, '\\\\');
      out += `[${body.startsWith('!') ? `^${body.slice(1)}` : body}]`;
      index = close;
    } else out += char.replace(/[.+^$()|\\[\]{}]/, '\\$&');
  }
  const regex = new RegExp(`^${out}$`, IGNORE_CASE ? 'is' : 's');
  compiledFnmatch.set(pattern, regex);
  return regex;
}

function globToRegExp(pattern: string): RegExp {
  const cached = compiled.get(pattern);
  if (cached) return cached;
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.?\/+/, '');
  const regex = new RegExp(`^(?:.*/)?${translate(normalized)}$`, IGNORE_CASE ? 'i' : '');
  compiled.set(pattern, regex);
  return regex;
}

function translate(pattern: string): string {
  let out = '';
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index]!;
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        const atSegmentStart = index === 0 || pattern[index - 1] === '/';
        if (atSegmentStart && pattern[index + 2] === '/') {
          out += '(?:.*/)?';
          index += 3;
        } else {
          out += '.*';
          index += 2;
        }
      } else {
        out += '[^/]*';
        index += 1;
      }
    } else if (char === '?') {
      out += '[^/]';
      index += 1;
    } else if (char === '[') {
      const close = pattern.indexOf(']', index + 2);
      if (close === -1) {
        out += '\\[';
        index += 1;
      } else {
        const body = pattern.slice(index + 1, close).replace(/\\/g, '\\\\');
        out += `[${body.startsWith('!') ? `^${body.slice(1)}` : body}]`;
        index = close + 1;
      }
    } else if (char === '{') {
      const close = pattern.indexOf('}', index);
      if (close === -1) {
        out += '\\{';
        index += 1;
      } else {
        const alternatives = pattern.slice(index + 1, close).split(',').map(translate);
        out += `(?:${alternatives.join('|')})`;
        index = close + 1;
      }
    } else {
      out += char.replace(/[.+^$()|\\\]}]/, '\\$&');
      index += 1;
    }
  }
  return out;
}
