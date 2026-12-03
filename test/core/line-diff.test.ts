import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createCore } from '../../src/core/core.ts';
import { splitLines, unifiedDiff } from '../../src/core/line-diff.ts';
import { createMcp } from '../../src/mcp.ts';
import { callTool, makeTree, tempDir } from '../helpers.ts';

/** Applies the hunks of a unified diff to `before`; a correct diff gives back `after`. */
function applyHunks(before: string, diff: string): string {
  const source = splitLines(before);
  const result: string[] = [];
  let next = 0;
  const lines = diff.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const header = /^@@ -(\d+),(\d+) \+\d+,\d+ @@$/.exec(lines[i]!);
    if (!header) continue;
    const oldStart = Number(header[1]);
    const oldCount = Number(header[2]);
    const from = oldCount === 0 ? oldStart : oldStart - 1;
    while (next < from) result.push(source[next++]!);
    for (i += 1; i < lines.length && /^[ +-]/.test(lines[i]!) && !lines[i]!.startsWith('@@'); i++) {
      const op = lines[i]![0];
      const text = lines[i]!.slice(1);
      if (op === ' ' || op === '-') {
        assert.equal(source[next], text, 'a context or removed line matches the old text');
        next += 1;
      }
      if (op === ' ' || op === '+') result.push(text);
    }
    i -= 1;
  }
  while (next < source.length) result.push(source[next++]!);
  return result.join('\n');
}

test('a small change gives the hunk git would print', () => {
  const before = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n';
  const after = 'one\ntwo\nTHREE\nfour\nfive\nsix\nseven\neight\nnine\n';
  assert.equal(
    unifiedDiff(before, after, 'a.txt'),
    [
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,8 +1,9 @@',
      ' one',
      ' two',
      '-three',
      '+THREE',
      ' four',
      ' five',
      ' six',
      ' seven',
      ' eight',
      '+nine',
      '',
    ].join('\n'),
  );
  assert.equal(unifiedDiff(before, before, 'a.txt'), '', 'no change, no diff');
  assert.match(unifiedDiff(null, 'x\n', 'new.txt'), /^diff --git a\/new\.txt b\/new\.txt\nnew file mode 100644\n--- \/dev\/null\n\+\+\+ b\/new\.txt\n@@ -0,0 \+1,1 @@\n\+x\n$/);
  assert.match(unifiedDiff('x\n', null, 'old.txt'), /deleted file mode 100644\n--- a\/old\.txt\n\+\+\+ \/dev\/null\n@@ -1,1 \+0,0 @@\n-x\n$/);
});

test('random edits always give a diff that turns the old text into the new one', () => {
  let seed = 7;
  const random = (limit: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % limit;
  };
  for (let round = 0; round < 200; round++) {
    const before = Array.from({ length: random(40) }, () => `line ${random(8)}`);
    const after = [...before];
    for (let edits = random(6); edits > 0; edits--) {
      const at = random(after.length + 1);
      if (random(2) === 0 && after.length > 0) after.splice(Math.min(at, after.length - 1), 1);
      else after.splice(at, 0, `new ${random(5)}`);
    }
    const oldText = before.join('\n');
    const newText = after.join('\n');
    const diff = unifiedDiff(oldText, newText, 'f', random(4));
    assert.equal(applyHunks(oldText, diff), splitLines(newText).join('\n'), `round ${round}`);
  }
});

test('outside a git repository, git_diff shows what apply_patch changed', async (t) => {
  const root = await tempDir(t);
  await makeTree(root, [
    { path: 'notes/todo.txt', text: 'buy milk\ncall mom\n' },
    { path: 'notes/old.txt', text: 'obsolete\n' },
  ]);
  await mkdir(path.join(root, 'empty'));
  const mcp = createMcp({ core: await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null }), startedAt: new Date() });
  const patched = await callTool(mcp, 'apply_patch', {
    intent: 'Update notes',
    patch: [
      '*** Begin Patch',
      '*** Update File: notes/todo.txt',
      '@@',
      ' buy milk',
      '-call mom',
      '+call dad',
      '*** Add File: notes/new.txt',
      '+fresh',
      '*** Delete File: notes/old.txt',
      '*** End Patch',
    ].join('\n'),
  });
  assert.equal(patched.isError, false, patched.text);
  const diff = await callTool(mcp, 'git_diff', { path: 'notes' });
  assert.equal(diff.isError, false, diff.text);
  assert.deepEqual(diff.data.warnings, ['non-git diff fallback']);
  assert.deepEqual(diff.data.files, [
    { path: 'notes/new.txt', status: 'added', binary: false },
    { path: 'notes/old.txt', status: 'deleted', binary: false },
    { path: 'notes/todo.txt', status: 'modified', binary: false },
  ]);
  assert.match(diff.data.diff, /-call mom\n\+call dad\n/);
  const elsewhere = await callTool(mcp, 'git_diff', { path: 'empty' });
  assert.equal(elsewhere.data.diff, '', 'only the requested paths');
});
