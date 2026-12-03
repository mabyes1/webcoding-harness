import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesAnyGlob } from '../../src/core/glob.ts';

// Each expectation was checked against the reference: fnmatch.fnmatch(rel, pat) or PurePosixPath(rel).match(pat).
const CASES: [string, string, boolean][] = [
  ['src/deep/a.ts', 'src/*.ts', true],
  ['src/a.ts', 'src/*.ts', true],
  ['packages/x/src/a.ts', 'src/*.ts', true],
  ['a/b/c.md', '*.md', true],
  ['docs/sub/x.md', 'docs/*', true],
  ['x.py', '[!a]*.py', true],
  ['a.py', '[!a]*.py', false],
  ['lib/a.min.js', '*.min.js', true],
  ['a/b', 'a?b', true],
  ['src/a.js', 'src/*.ts', false],
  ['test/a.ts', 'src/*.ts', false],
];

test('glob patterns match the way the reference matches them', () => {
  for (const [path, pattern, expected] of CASES) {
    assert.equal(matchesAnyGlob(path, [pattern]), expected, `${pattern} on ${path}`);
  }
});

test('the extras the reference lacks still work: ** and {a,b}', () => {
  assert.equal(matchesAnyGlob('src/a/b/c.ts', ['src/**/*.ts']), true);
  assert.equal(matchesAnyGlob('src/c.tsx', ['*.{ts,tsx}']), true);
  assert.equal(matchesAnyGlob('src/c.js', ['*.{ts,tsx}']), false);
});
