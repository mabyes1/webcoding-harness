import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { applyPatch, commitStaged, type PatchScope, type StagedFile } from '../../src/core/apply-patch.ts';
import { ToolFailure } from '../../src/core/errors.ts';
import { Workspace } from '../../src/core/workspace.ts';
import { renderApplyPatch } from '../../src/tools/apply-patch.ts';
import { makeTree, tempDir, type FileSpec } from '../helpers.ts';

interface Golden {
  files: FileSpec[];
  cases: {
    name: string;
    cwd: string;
    args: { patch: string; dry_run: boolean };
    result?: Record<string, unknown>;
    failure?: Record<string, unknown>;
    text?: string;
    /** Every file in the workspace afterwards: path to base64 content. */
    after: Record<string, string>;
  }[];
}

const golden = JSON.parse(readFileSync(new URL('../golden/apply-patch.json', import.meta.url), 'utf8')) as Golden;

/** Cases where this port is deliberately more forgiving than the reference; each has its own test below. */
const DELIBERATE_DIFFERENCES = new Set(['blank lines between sections']);

/** Failure details this port adds to tell the model more than the reference did; each has its own test below. */
const ADDED_DETAILS = ['diagnosis', 'closest_line', 'first_difference_line'];

function withoutAddedDetails(failure: unknown): unknown {
  if (!failure || typeof failure !== 'object') return failure;
  const { details, ...rest } = failure as { details?: Record<string, unknown> };
  if (!details) return failure;
  return { ...rest, details: Object.fromEntries(Object.entries(details).filter(([key]) => !ADDED_DETAILS.includes(key))) };
}

async function scopeFor(root: string, cwd = '.'): Promise<PatchScope> {
  const workspace = await Workspace.open(root);
  const base = path.join(workspace.root, ...cwd.split('/').filter((part) => part !== '.'));
  return {
    workspace,
    cwd: base,
    resolveExisting: (rawPath) => workspace.resolveExistingAt(base, rawPath),
    resolveForWrite: (rawPath) => workspace.resolveForWriteAt(base, rawPath),
  };
}

/** Every file under `root`, as path to base64 content. */
async function treeBytes(root: string, prefix = ''): Promise<Record<string, string>> {
  const tree: Record<string, string> = {};
  for (const entry of (await readdir(path.join(root, prefix), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(tree, await treeBytes(root, relative));
    else tree[relative] = (await readFile(path.join(root, relative))).toString('base64');
  }
  return tree;
}

const patch = (...lines: string[]) => `${['*** Begin Patch', ...lines, '*** End Patch'].join('\n')}\n`;

async function workspaceWith(t: TestContext, files: FileSpec[]) {
  const root = await tempDir(t);
  await makeTree(root, files);
  const read = (file: string) => readFile(path.join(root, file), 'utf8');
  return { root, scope: await scopeFor(root), read };
}

test('apply_patch answers the recorded cases like the reference implementation', async (t) => {
  for (const recorded of golden.cases) {
    if (DELIBERATE_DIFFERENCES.has(recorded.name)) continue;
    await t.test(recorded.name, async (t) => {
      const root = await tempDir(t);
      await makeTree(root, golden.files);
      const realRoot = (await Workspace.open(root)).root;
      const args = { ...recorded.args, patch: recorded.args.patch.replaceAll('{ROOT}', realRoot) };
      let actual: { result?: unknown; failure?: unknown; text?: string };
      try {
        const result = await applyPatch(args, await scopeFor(root, recorded.cwd));
        actual = { result: { ...result, ok: true }, text: renderApplyPatch(result) };
      } catch (error) {
        if (!(error instanceof ToolFailure)) throw error;
        actual = {
          failure: {
            code: error.code,
            message: error.message,
            category: error.category,
            retryable: error.retryable,
            details: error.details,
          },
        };
      }
      const portable = JSON.parse(JSON.stringify(actual).replaceAll(JSON.stringify(realRoot).slice(1, -1), '{ROOT}'));
      assert.deepEqual(withoutAddedDetails(portable.failure), recorded.failure);
      assert.deepEqual(portable.result, recorded.result);
      assert.deepEqual(portable.text, recorded.text);
      assert.deepEqual(await treeBytes(root), recorded.after, 'files on disk afterwards');
    });
  }
});

test('blank lines between file sections are separators', async (t) => {
  // The reference rejects this patch ("Invalid empty patch line."); models write it all the time.
  const { scope, read } = await workspaceWith(t, [{ path: 'notes.txt', text: 'alpha\nbeta\n' }]);
  const result = await applyPatch(
    { patch: patch('*** Update File: notes.txt', '-beta', '+BETA', '', '', '*** Add File: extra.txt', '+extra') },
    scope,
  );
  assert.equal(result.summary, 'M notes.txt\nA extra.txt');
  assert.equal(await read('notes.txt'), 'alpha\nBETA\n');
  assert.equal(await read('extra.txt'), 'extra\n');
});

/** The failure a patch ends with; the test fails if the patch applies. */
async function failureOf(scope: PatchScope, text: string): Promise<ToolFailure> {
  try {
    await applyPatch({ patch: text }, scope);
  } catch (error) {
    if (error instanceof ToolFailure) return error;
    throw error;
  }
  assert.fail('the patch applied');
}

test('a hunk that does not match says which hunk, where the file comes closest and what differs there', async (t) => {
  // From a real Gemini patch: the last hunk claimed a closing brace after `});` that the file does not have.
  const file = [
    'function frame() {',
    '  Instructor.frame(time, {',
    '    seconds: run.seconds,',
    '    view: currentView(),',
    '  });',
    '  if (lastState) dirty = true;',
    '}',
    '',
  ].join('\n');
  const { scope, read } = await workspaceWith(t, [{ path: 'game.js', text: file }]);
  const failure = await failureOf(
    scope,
    patch(
      '*** Update File: game.js',
      '@@ -1,2 +1,2 @@',
      '-function frame() {',
      '+function frame(time) {',
      '@@ -3,4 +3,5 @@',
      '     seconds: run.seconds,',
      '     view: currentView(),',
      '+    weather,',
      '   });',
      ' }',
    ),
  );
  assert.equal(failure.code, 'PATCH_CONTEXT_NOT_FOUND');
  assert.equal(failure.details.hunk_index, 1);
  assert.equal(failure.details.closest_line, 3);
  assert.equal(failure.details.first_difference_line, 6);
  assert.equal(
    failure.details.diagnosis,
    [
      'Hunk 2 of 2 (@@ -3) is the one that failed; no file was changed, so send the whole patch again with this hunk fixed.',
      "Closest place: line 3, where 3 of the hunk's 4 old lines agree. First difference at line 6:",
      '  patch expects: "}"',
      '  file has:      "  if (lastState) dirty = true;"',
      'Current lines 3-6:',
      '  3 |     seconds: run.seconds,',
      '  4 |     view: currentView(),',
      '  5 |   });',
      '  6 |   if (lastState) dirty = true;',
    ].join('\n'),
  );
  assert.equal(await read('game.js'), file, 'the first hunk, which matched, was not written either');
});

test('a hunk that differs only in indentation still finds its place, and says so', async (t) => {
  const { scope } = await workspaceWith(t, [{ path: 'a.py', text: 'def f():\n\treturn 1\n\n\ndef g():\n    return 2\n' }]);
  const failure = await failureOf(scope, patch('*** Update File: a.py', ' def f():', '-    return 1', '+    return 3'));
  assert.equal(failure.details.closest_line, 1);
  assert.match(String(failure.details.diagnosis), /patch expects: " {4}return 1"\n {2}file has: {6}"\\treturn 1" {2}<- only whitespace differs/);
});

test('a hunk with none of its lines in the file says to check the path, and a hunk past the end says so', async (t) => {
  const { scope } = await workspaceWith(t, [{ path: 'notes.txt', text: 'alpha\nbeta\n' }]);
  const nowhere = await failureOf(scope, patch('*** Update File: notes.txt', '-something else', '+x'));
  assert.equal(nowhere.details.closest_line, null);
  assert.match(String(nowhere.details.diagnosis), /None of its lines are in the file/);

  const pastTheEnd = await failureOf(scope, patch('*** Update File: notes.txt', ' beta', '-gamma', '+G'));
  assert.equal(pastTheEnd.details.first_difference_line, 3);
  assert.match(String(pastTheEnd.details.diagnosis), /file has: {6}\(end of file\)/);
});

test('an empty line inside a hunk is an empty context line', async (t) => {
  // Editors and chat clients strip the single space that marks an empty context line.
  const { scope, read } = await workspaceWith(t, [{ path: 'code.py', text: 'a = 1\n\nb = 2\n\nb = 2\n' }]);
  await applyPatch({ patch: patch('*** Update File: code.py', ' a = 1', '', '-b = 2', '+b = 3') }, scope);
  assert.equal(await read('code.py'), 'a = 1\n\nb = 3\n\nb = 2\n', 'the empty line anchored the hunk to the first occurrence');
});

test('an end-of-file marker is accepted', async (t) => {
  const { scope, read } = await workspaceWith(t, [{ path: 'notes.txt', text: 'alpha\nbeta\n' }]);
  await applyPatch(
    { patch: patch('*** Update File: notes.txt', ' beta', '+gamma', '*** End of File', '*** Add File: extra.txt', '+extra') },
    scope,
  );
  assert.equal(await read('notes.txt'), 'alpha\nbeta\ngamma\n');
  assert.equal(await read('extra.txt'), 'extra\n');
});

test('characters that only look like line breaks are left alone', async (t) => {
  // A form feed or a Unicode line separator inside a line is content, not the end of the line.
  const original = 'page one\fstill line one\nline two\nlast\n';
  const { scope, read } = await workspaceWith(t, [{ path: 'odd.txt', text: original }]);
  await applyPatch({ patch: patch('*** Update File: odd.txt', '-last', '+LAST') }, scope);
  assert.equal(await read('odd.txt'), original.replace('last', 'LAST'));
});

test('a file changed after planning is not overwritten', async (t) => {
  const { root, read } = await workspaceWith(t, [
    { path: 'a.txt', text: 'planned against this\n' },
    { path: 'b.txt', text: 'b before\n' },
  ]);
  const planned = async (name: string, content: string): Promise<StagedFile> => {
    const data = await readFile(path.join(root, name));
    const { createHash } = await import('node:crypto');
    const { stat } = await import('node:fs/promises');
    return {
      display: name,
      path: path.join(root, name),
      content,
      baseline: { data, mode: (await stat(path.join(root, name))).mode & 0o777, digest: createHash('sha256').update(data).digest('hex') },
      mode: null,
    };
  };
  const changes = [await planned('b.txt', 'b after\n'), await planned('a.txt', 'a after\n')];
  await writeFile(path.join(root, 'a.txt'), 'someone else edited this\n');

  await assert.rejects(commitStaged(changes), (error) => {
    assert.ok(error instanceof ToolFailure);
    assert.equal(error.code, 'PATCH_CONFLICT');
    assert.equal(error.retryable, true);
    assert.equal(error.details.path, 'a.txt');
    return true;
  });
  assert.equal(await read('a.txt'), 'someone else edited this\n');
  assert.equal(await read('b.txt'), 'b before\n', 'the other file of the same patch is untouched too');
  assert.deepEqual((await readdir(root)).sort(), ['a.txt', 'b.txt'], 'no temporary or backup files are left');
});

test('a failed write restores what was already replaced', async (t) => {
  const { root, read } = await workspaceWith(t, [
    { path: 'first.txt', text: 'first before\n' },
    { path: 'blocker', text: 'a file where a directory is needed\n' },
  ]);
  const { createHash } = await import('node:crypto');
  const { stat } = await import('node:fs/promises');
  const data = await readFile(path.join(root, 'first.txt'));
  const changes: StagedFile[] = [
    {
      display: 'first.txt',
      path: path.join(root, 'first.txt'),
      content: 'first after\n',
      baseline: { data, mode: (await stat(path.join(root, 'first.txt'))).mode & 0o777, digest: createHash('sha256').update(data).digest('hex') },
      mode: null,
    },
    {
      display: 'blocker/child.txt',
      path: path.join(root, 'blocker', 'child.txt'),
      content: 'cannot be created\n',
      baseline: { data: null, mode: null, digest: null },
      mode: null,
    },
  ];
  await assert.rejects(commitStaged(changes), (error) => {
    assert.ok(error instanceof ToolFailure);
    assert.equal(error.code, 'PATCH_WRITE_FAILED');
    assert.match(error.message, /no files were changed/);
    return true;
  });
  assert.equal(await read('first.txt'), 'first before\n');
  assert.deepEqual((await readdir(root)).sort(), ['blocker', 'first.txt']);
});

test('patches sent at the same time are applied one after another', async (t) => {
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index}`);
  const { scope, read } = await workspaceWith(t, [{ path: 'shared.txt', text: `${lines.join('\n')}\n` }]);
  // Twenty edits to twenty different lines of one file, all started together.
  await Promise.all(
    lines.map((line, index) =>
      applyPatch({ patch: patch('*** Update File: shared.txt', `-${line}`, `+edited ${index}`) }, scope),
    ),
  );
  assert.equal(await read('shared.txt'), `${lines.map((_, index) => `edited ${index}`).join('\n')}\n`);
});

test('a link out of the workspace cannot be patched through', async (t) => {
  const temp = await tempDir(t);
  await makeTree(temp, [
    { path: 'ws/inside.txt', text: 'inside\n' },
    { path: 'outside/secret.txt', text: 'secret\n' },
  ]);
  const { linkDirectory } = await import('../helpers.ts');
  await linkDirectory(path.join(temp, 'outside'), path.join(temp, 'ws', 'escape'));
  const scope = await scopeFor(path.join(temp, 'ws'));
  const attempt = (...lines: string[]) => applyPatch({ patch: patch(...lines) }, scope);
  await assert.rejects(attempt('*** Update File: escape/secret.txt', '-secret', '+changed'), { code: 'PATH_OUTSIDE_WORKSPACE' });
  await assert.rejects(attempt('*** Add File: escape/new.txt', '+x'), { code: 'PATH_OUTSIDE_WORKSPACE' });
  await assert.rejects(attempt('*** Delete File: escape/secret.txt'), { code: 'PATH_OUTSIDE_WORKSPACE' });
  await assert.rejects(attempt('*** Update File: inside.txt', '*** Move to: escape/moved.txt'), { code: 'PATH_OUTSIDE_WORKSPACE' });
  assert.equal(await readFile(path.join(temp, 'outside', 'secret.txt'), 'utf8'), 'secret\n');
  assert.deepEqual(await readdir(path.join(temp, 'outside')), ['secret.txt']);
  assert.equal(await readFile(path.join(temp, 'ws', 'inside.txt'), 'utf8'), 'inside\n');
});
