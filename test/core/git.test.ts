import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ToolFailure } from '../../src/core/errors.ts';
import { gitDiff, gitLog, gitStatus, type GitScope } from '../../src/core/git.ts';
import { Workspace } from '../../src/core/workspace.ts';
import { renderGitDiff, renderGitLog, renderGitStatus } from '../../src/tools/git.ts';
import { tempDir } from '../helpers.ts';

type Step = { write: string; text: string } | { remove: string } | { git: string[]; date?: string };

interface Golden {
  identity: Record<string, string>;
  steps: Step[];
  cases: {
    tool: 'git_status' | 'git_diff' | 'git_log';
    name: string;
    cwd: string;
    args: Record<string, unknown>;
    result?: Record<string, unknown>;
    failure?: { code: string; message: string; category: string };
    text?: string;
  }[];
}

const golden = JSON.parse(readFileSync(new URL('../golden/git.json', import.meta.url), 'utf8')) as Golden;

/** Run git with a fixed identity and none of this machine's configuration, so every run builds the same commits. */
function git(root: string, args: string[], date?: string): void {
  execFileSync('git', args, {
    cwd: root,
    stdio: 'ignore',
    env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) },
  });
}

async function build(root: string, steps: readonly Step[]): Promise<void> {
  await writeFile(path.join(root, 'empty.gitconfig'), '');
  Object.assign(process.env, golden.identity, { GIT_CONFIG_GLOBAL: path.join(root, 'empty.gitconfig') });
  for (const step of steps) {
    if ('write' in step) {
      const target = path.join(root, ...step.write.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, step.text);
    } else if ('remove' in step) {
      await rm(path.join(root, ...step.remove.split('/')));
    } else {
      git(root, step.git, step.date);
    }
  }
}

async function scopeFor(root: string, cwd = '.'): Promise<GitScope> {
  const workspace = await Workspace.open(root);
  const base = path.join(workspace.root, ...cwd.split('/').filter((part) => part !== '.'));
  return {
    workspace,
    resolveExisting: (rawPath) => workspace.resolveExistingAt(base, rawPath),
    resolveForWrite: (rawPath) => workspace.resolveForWriteAt(base, rawPath),
  };
}

const TOOLS = {
  git_status: { run: gitStatus, render: renderGitStatus },
  git_diff: { run: gitDiff, render: renderGitDiff },
  git_log: { run: gitLog, render: renderGitLog },
} as const;

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('git tools answer the recorded cases like the reference implementation', { skip: !hasGit() }, async (t) => {
  const root = await tempDir(t);
  await build(root, golden.steps);
  const realRoot = (await Workspace.open(root)).root;
  // The reference reports git's own "not a repository" text as a warning; this port reports none.
  const comparable = (tool: string, result: Record<string, unknown>) => {
    const { warnings, ...rest } = result;
    return tool === 'git_status' ? rest : result;
  };

  for (const recorded of golden.cases) {
    await t.test(`${recorded.tool}: ${recorded.name}`, async () => {
      const tool = TOOLS[recorded.tool];
      let actual: { result?: Record<string, unknown>; failure?: { code: string; message: string; category: string }; text?: string };
      try {
        const result = await (tool.run as (args: object, scope: GitScope) => Promise<object>)(
          recorded.args,
          await scopeFor(root, recorded.cwd),
        );
        actual = { result: { ...result, ok: true }, text: (tool.render as (result: object) => string)(result) };
      } catch (error) {
        if (!(error instanceof ToolFailure)) throw error;
        actual = { failure: { code: error.code, message: error.message, category: error.category } };
      }
      const portable = JSON.parse(
        JSON.stringify(actual).replaceAll(JSON.stringify(realRoot).slice(1, -1), '{ROOT}'),
      ) as typeof actual;

      assert.equal(portable.failure?.code, recorded.failure?.code);
      assert.equal(portable.failure?.category, recorded.failure?.category);
      if (recorded.failure && recorded.failure.code !== 'GIT_ERROR') {
        // GIT_ERROR carries git's own wording, which changes between git versions.
        assert.equal(portable.failure?.message, recorded.failure.message);
      }
      assert.deepEqual(
        portable.result && comparable(recorded.tool, portable.result),
        recorded.result && comparable(recorded.tool, recorded.result),
      );
      assert.equal(portable.text, recorded.text);
    });
  }
});

/** A small repository in `<temp>/repo` with one commit. */
async function smallRepository(t: TestContext, extraSteps: Step[] = []) {
  const root = await tempDir(t);
  await build(root, [
    { write: 'repo/a file.txt', text: 'one\n' },
    { write: 'repo/b.txt', text: 'one\n' },
    { git: ['init', '--quiet', '--initial-branch=main', 'repo'] },
    { git: ['-C', 'repo', 'add', '.'] },
    { git: ['-C', 'repo', 'commit', '--quiet', '-m', 'First'], date: '2024-01-01T10:00:00+00:00' },
    ...extraSteps,
  ]);
  return root;
}

test('diff reports file names that contain spaces', { skip: !hasGit() }, async (t) => {
  const root = await smallRepository(t, [{ write: 'repo/a file.txt', text: 'one\ntwo\n' }]);
  const result = await gitDiff({}, await scopeFor(root, 'repo'));
  assert.deepEqual(result.files, [{ path: 'a file.txt', status: 'modified', binary: false }]);
});

test('status of a file path reports its repository', { skip: !hasGit() }, async (t) => {
  const root = await smallRepository(t, [{ write: 'repo/b.txt', text: 'changed\n' }]);
  const result = await gitStatus({ path: 'repo/b.txt' }, await scopeFor(root));
  assert.equal(result.is_repo, true);
  assert.deepEqual(result.entries.map((entry) => `${entry.index_status}${entry.worktree_status} ${entry.path}`), [' M b.txt']);
});

test('a repository with no commits yet has a status and an empty head', { skip: !hasGit() }, async (t) => {
  const root = await tempDir(t);
  await build(root, [
    { write: 'fresh/new.txt', text: 'x\n' },
    { git: ['init', '--quiet', '--initial-branch=main', 'fresh'] },
  ]);
  const status = await gitStatus({ path: 'fresh' }, await scopeFor(root));
  assert.equal(status.is_repo, true);
  assert.equal(status.head, '');
  assert.deepEqual(status.entries.map((entry) => entry.path), ['new.txt']);
  await assert.rejects(gitLog({ path: 'fresh' }, await scopeFor(root)), { code: 'GIT_ERROR' });
});

test('one call cannot span two repositories', { skip: !hasGit() }, async (t) => {
  const root = await smallRepository(t, [
    { write: 'other/c.txt', text: 'x\n' },
    { git: ['init', '--quiet', '--initial-branch=main', 'other'] },
  ]);
  await assert.rejects(gitDiff({ paths: ['repo/b.txt', 'other/c.txt'] }, await scopeFor(root)), {
    code: 'INVALID_ARGUMENT',
    message: 'A single Git tool call cannot span multiple repositories.',
  });
});

test('a repository that contains the workspace is not used', { skip: !hasGit() }, async (t) => {
  // The workspace is `repo/inner`; the repository root is its parent, outside what the caller may see.
  const root = await smallRepository(t, [{ write: 'repo/inner/c.txt', text: 'x\n' }]);
  const scope = await scopeFor(path.join(root, 'repo', 'inner'));
  assert.equal((await gitStatus({}, scope)).is_repo, false);
  assert.equal((await gitLog({}, scope)).is_repo, false);
  assert.deepEqual((await gitDiff({}, scope)).warnings, ['non-git diff fallback']);
});

test('paths outside the workspace are refused before git runs', { skip: !hasGit() }, async (t) => {
  const root = await smallRepository(t);
  const scope = await scopeFor(path.join(root, 'repo'));
  await assert.rejects(gitStatus({ path: '../other' }, scope), { code: 'PATH_OUTSIDE_WORKSPACE' });
  await assert.rejects(gitDiff({ path: path.join(root, 'empty.gitconfig') }, scope), { code: 'ABSOLUTE_PATH_DENIED' });
  await assert.rejects(gitLog({ path: '/etc' }, scope), { code: 'ABSOLUTE_PATH_DENIED' });
});
