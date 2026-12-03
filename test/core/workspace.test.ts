import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ToolFailure } from '../../src/core/errors.ts';
import { Workspace } from '../../src/core/workspace.ts';
import { linkDirectory, makeTree, tempDir } from '../helpers.ts';

const IS_WINDOWS = process.platform === 'win32';

/** A workspace in `<temp>/ws` with a sibling `<temp>/outside` that nothing may reach. */
async function fixture(t: TestContext) {
  const temp = await tempDir(t);
  await makeTree(temp, [
    { path: 'ws/a.txt', text: 'a\n' },
    { path: 'ws/sub/b.txt', text: 'b\n' },
    { path: 'outside/secret.txt', text: 'secret\n' },
  ]);
  const root = path.join(temp, 'ws');
  return { temp, root, outside: path.join(temp, 'outside'), workspace: await Workspace.open(root) };
}

async function failureCode(action: Promise<unknown>): Promise<string> {
  try {
    await action;
  } catch (error) {
    assert.ok(error instanceof ToolFailure, `expected a ToolFailure, got ${String(error)}`);
    return error.code;
  }
  assert.fail('expected the call to be refused');
}

test('relative paths resolve from the base and are displayed from the root', async (t) => {
  const { root, workspace } = await fixture(t);
  const resolved = await workspace.resolveExistingAt(path.join(root, 'sub'), 'b.txt');
  assert.equal(resolved.display, 'sub/b.txt');
  assert.equal(resolved.path, path.join(root, 'sub', 'b.txt'));
  assert.equal((await workspace.resolveExistingAt(root, '.')).display, '.');
  assert.equal((await workspace.resolveExistingAt(root, '')).display, '.');
});

test('an absolute path is accepted only inside the workspace', async (t) => {
  const { root, outside, workspace } = await fixture(t);
  const inside = await workspace.resolveExistingAt(path.join(root, 'sub'), path.join(root, 'a.txt'));
  assert.equal(inside.display, 'a.txt', 'an absolute path ignores the base');
  assert.equal(
    await failureCode(workspace.resolveExistingAt(root, path.join(outside, 'secret.txt'))),
    'ABSOLUTE_PATH_DENIED',
  );
  assert.equal(await failureCode(workspace.resolveExistingAt(root, '/etc/passwd')), 'ABSOLUTE_PATH_DENIED');
});

test('climbing with .. is refused even when it would stay inside', async (t) => {
  const { root, workspace } = await fixture(t);
  assert.equal(await failureCode(workspace.resolveExistingAt(root, '../outside/secret.txt')), 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(await failureCode(workspace.resolveExistingAt(path.join(root, 'sub'), '../a.txt')), 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(await failureCode(workspace.resolveExistingAt(root, 'sub/../../outside')), 'PATH_OUTSIDE_WORKSPACE');
});

test('Windows path tricks are refused', { skip: !IS_WINDOWS }, async (t) => {
  const { root, workspace } = await fixture(t);
  assert.equal(await failureCode(workspace.resolveExistingAt(root, '..\\outside\\secret.txt')), 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(await failureCode(workspace.resolveExistingAt(root, '\\Windows\\win.ini')), 'ABSOLUTE_PATH_DENIED');
  assert.equal(await failureCode(workspace.resolveExistingAt(root, 'C:Windows')), 'INVALID_ARGUMENT');
  assert.equal(await failureCode(workspace.resolveExistingAt(root, 'a.txt:stream')), 'INVALID_ARGUMENT');
  assert.equal((await workspace.resolveExistingAt(root, 'sub\\b.txt')).display, 'sub/b.txt');
});

test('a link that points out of the workspace cannot be read through', async (t) => {
  const { root, outside, workspace } = await fixture(t);
  await linkDirectory(outside, path.join(root, 'escape'));
  assert.equal(await failureCode(workspace.resolveExistingAt(root, 'escape/secret.txt')), 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(await failureCode(workspace.resolveExistingAt(root, 'escape')), 'SYMLINK_ESCAPE');
  assert.equal(
    await failureCode(workspace.resolveExistingAt(root, path.join(root, 'escape', 'secret.txt'))),
    'ABSOLUTE_PATH_DENIED',
  );
});

test('a link that stays inside the workspace resolves to its real location', async (t) => {
  const { root, workspace } = await fixture(t);
  await linkDirectory(path.join(root, 'sub'), path.join(root, 'alias'));
  assert.equal((await workspace.resolveExistingAt(root, 'alias/b.txt')).display, 'sub/b.txt');
});

test('a link that points out of the workspace cannot be written through', async (t) => {
  const { root, outside, workspace } = await fixture(t);
  await linkDirectory(outside, path.join(root, 'escape'));
  assert.equal(await failureCode(workspace.resolveForWriteAt(root, 'escape/secret.txt')), 'SYMLINK_ESCAPE');
  assert.equal(await failureCode(workspace.resolveForWriteAt(root, 'escape/new.txt')), 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(await failureCode(workspace.resolveForWriteAt(root, 'escape/new/deep/file.txt')), 'PATH_OUTSIDE_WORKSPACE');
});

test('a write target may be new, along with its parent directories', async (t) => {
  const { root, workspace } = await fixture(t);
  const existing = await workspace.resolveForWriteAt(root, 'a.txt');
  assert.deepEqual([existing.display, existing.existed], ['a.txt', true]);
  const created = await workspace.resolveForWriteAt(path.join(root, 'sub'), 'new/deeper/file.txt');
  assert.deepEqual([created.display, created.existed], ['sub/new/deeper/file.txt', false]);
  assert.equal(created.path, path.join(root, 'sub', 'new', 'deeper', 'file.txt'));
  assert.equal(await failureCode(workspace.resolveForWriteAt(root, '.')), 'INVALID_ARGUMENT');
  assert.equal(await failureCode(workspace.resolveForWriteAt(root, '../new.txt')), 'PATH_OUTSIDE_WORKSPACE');
});

test('a missing path reports where it looked', async (t) => {
  const { root, workspace } = await fixture(t);
  await assert.rejects(workspace.resolveExistingAt(path.join(root, 'sub'), 'nope/x.txt'), (error) => {
    assert.ok(error instanceof ToolFailure);
    assert.equal(error.code, 'NOT_FOUND');
    assert.equal(error.details.base, 'sub');
    assert.equal(error.details.attempted_path, 'sub/nope/x.txt');
    return true;
  });
});

test('the base directory is re-checked on every use', async (t) => {
  const { root, outside, workspace } = await fixture(t);
  assert.equal(await failureCode(workspace.resolveExistingAt(path.join(root, 'gone'), 'a.txt')), 'NOT_FOUND');
  assert.equal(await failureCode(workspace.resolveExistingAt(path.join(root, 'a.txt'), 'a.txt')), 'NOT_A_DIRECTORY');
  assert.equal(await failureCode(workspace.resolveExistingAt(outside, 'secret.txt')), 'PATH_OUTSIDE_WORKSPACE');
});

test('malformed paths are refused', async (t) => {
  const { root, workspace } = await fixture(t);
  assert.equal(await failureCode(workspace.resolveExistingAt(root, 'a\0.txt')), 'INVALID_ARGUMENT');
  assert.equal(await failureCode(workspace.resolveForWriteAt(root, '')), 'INVALID_ARGUMENT');
});

test('a workspace root must be a real, deliberate directory', async (t) => {
  const temp = await tempDir(t);
  await writeFile(path.join(temp, 'file.txt'), 'x');
  await mkdir(path.join(temp, 'real'));
  await linkDirectory(path.join(temp, 'real'), path.join(temp, 'link'));
  assert.equal(await failureCode(Workspace.open(path.join(temp, 'missing'))), 'INVALID_ARGUMENT');
  assert.equal(await failureCode(Workspace.open(path.join(temp, 'file.txt'))), 'INVALID_ARGUMENT');
  assert.equal(await failureCode(Workspace.open(os.homedir())), 'INVALID_ARGUMENT');
  assert.equal(await failureCode(Workspace.open(path.parse(temp).root)), 'INVALID_ARGUMENT');
  assert.equal((await Workspace.open(path.join(temp, 'link'))).root, path.join(temp, 'real'), 'the root is stored resolved');
});
