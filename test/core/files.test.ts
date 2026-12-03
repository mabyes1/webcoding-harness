import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { utimes } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ToolFailure } from '../../src/core/errors.ts';
import { matchesAnyGlob } from '../../src/core/glob.ts';
import { listDir, type ListDirArgs } from '../../src/core/list-dir.ts';
import { listFiles, type FileScope, type ListFilesArgs } from '../../src/core/list-files.ts';
import { readFile } from '../../src/core/read-file.ts';
import { searchText, type SearchTextArgs } from '../../src/core/search-text.ts';
import { Workspace } from '../../src/core/workspace.ts';
import { renderListDir } from '../../src/tools/list-dir.ts';
import { renderListFiles } from '../../src/tools/list-files.ts';
import { renderSearchText } from '../../src/tools/search-text.ts';
import { linkDirectory, makeTree, tempDir, type FileSpec } from '../helpers.ts';

interface Golden {
  files: FileSpec[];
  cases: {
    name: string;
    cwd: string;
    args: Record<string, unknown>;
    result?: Record<string, any>;
    failure?: { code: string; message: string; category: string };
    text?: string;
  }[];
}

const loadGolden = (name: string) =>
  JSON.parse(readFileSync(new URL(`../golden/${name}.json`, import.meta.url), 'utf8')) as Golden;

async function scopeFor(root: string, cwd = '.'): Promise<FileScope> {
  const workspace = await Workspace.open(root);
  const base = path.join(workspace.root, ...cwd.split('/').filter((part) => part !== '.'));
  return { workspace, resolveExisting: (rawPath) => workspace.resolveExistingAt(base, rawPath) };
}

async function workspaceWith(t: TestContext, files: FileSpec[]): Promise<{ root: string; scope: FileScope }> {
  const root = await tempDir(t);
  await makeTree(root, files);
  return { root, scope: await scopeFor(root) };
}

const paths = (result: { files: { path: string }[] }) => result.files.map((file) => file.path);

/** Replay a golden file: same tree, same calls, and compare what a caller can observe. */
async function replay<Result extends object>(
  t: TestContext,
  golden: Golden,
  run: (args: any, scope: FileScope) => Promise<Result>,
  render: (result: Result) => string,
  comparable: (result: Record<string, any>) => unknown,
): Promise<void> {
  const root = await tempDir(t);
  await makeTree(root, golden.files);
  const realRoot = (await Workspace.open(root)).root;
  for (const recorded of golden.cases) {
    await t.test(recorded.name, async () => {
      let actual: { result?: unknown; failure?: unknown; text?: string };
      try {
        const result = await run(recorded.args, await scopeFor(root, recorded.cwd));
        actual = { result: comparable({ ...result, ok: true }), text: render(result) };
      } catch (error) {
        if (!(error instanceof ToolFailure)) throw error;
        actual = { failure: { code: error.code, message: error.message, category: error.category } };
      }
      const portable = JSON.parse(JSON.stringify(actual).replaceAll(JSON.stringify(realRoot).slice(1, -1), '{ROOT}'));
      assert.deepEqual(portable.failure, recorded.failure);
      assert.deepEqual(portable.result, recorded.result && comparable(recorded.result));
      assert.deepEqual(portable.text, recorded.text);
    });
  }
}

test('list_files answers the recorded cases like the reference implementation', async (t) => {
  // Modification times are written in a different precision, so they are compared for presence only.
  const withoutTimes = (result: Record<string, any>) => ({
    ...result,
    files: result.files.map(({ modified, ...rest }: { modified: string }) => {
      assert.match(modified, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/);
      return rest;
    }),
  });
  await replay(t, loadGolden('list-files'), (args: ListFilesArgs, scope) => listFiles(args, scope), renderListFiles, withoutTimes);
});

test('list_dir answers the recorded cases like the reference implementation', async (t) => {
  const withoutTimes = (result: Record<string, any>) => ({
    ...result,
    entries: result.entries.map(({ modified, ...rest }: { modified: string }) => {
      assert.match(modified, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/);
      return rest;
    }),
  });
  await replay(t, loadGolden('list-dir'), (args: ListDirArgs, scope) => listDir(args, scope), renderListDir, withoutTimes);
});

test('list_dir goes deeper level by level, keeps the shallow entries under a limit, and reads as a tree', async (t) => {
  const { scope } = await workspaceWith(t, [
    { path: 'alpha/deep/deeper/x.txt', text: 'x' },
    { path: 'alpha/a.txt', text: 'x' },
    { path: 'beta/b.txt', text: 'x' },
    { path: 'top.txt', text: 'x' },
  ]);
  const listed = async (args: ListDirArgs) => (await listDir(args, scope)).entries.map((entry) => `${entry.path} ${entry.type}`);

  assert.deepEqual(await listed({}), ['alpha directory', 'beta directory', 'top.txt file']);
  assert.deepEqual(await listed({ max_depth: 3 }), ['alpha directory', 'beta directory', 'top.txt file'], 'max_depth needs recursive');
  assert.deepEqual(await listed({ recursive: true, max_depth: 2 }), [
    'alpha directory',
    'alpha/a.txt file',
    'alpha/deep directory',
    'beta directory',
    'beta/b.txt file',
    'top.txt file',
  ]);
  const limited = await listDir({ recursive: true, max_depth: 5, max_entries: 4 }, scope);
  assert.deepEqual(
    limited.entries.map((entry) => entry.path),
    ['alpha', 'alpha/a.txt', 'beta', 'top.txt'],
    'every top-level entry survives the limit; the cut falls in the second level',
  );
  assert.equal(limited.truncated, true);
});

test('list_dir shows a hidden or dependency directory that is named, and no link that leaves the workspace', async (t) => {
  const temp = await tempDir(t);
  await makeTree(temp, [
    { path: 'ws/.github/workflows/ci.yml', text: 'x' },
    { path: 'ws/node_modules/pkg/index.js', text: 'x' },
    { path: 'ws/real/kept.txt', text: 'x' },
    { path: 'outside/secret.txt', text: 'x' },
  ]);
  const root = path.join(temp, 'ws');
  await linkDirectory(path.join(temp, 'outside'), path.join(root, 'escape'));
  await linkDirectory(path.join(root, 'real'), path.join(root, 'alias'));
  const scope = await scopeFor(root);
  const listed = async (args: ListDirArgs) => (await listDir(args, scope)).entries.map((entry) => `${entry.path} ${entry.type}`);

  assert.deepEqual(await listed({}), ['alias symlink', 'real directory']);
  assert.deepEqual(await listed({ path: '.github' }), ['.github/workflows directory']);
  assert.deepEqual(await listed({ path: 'node_modules' }), ['node_modules/pkg directory']);
  assert.deepEqual(await listed({ recursive: true, max_depth: 3 }), ['alias symlink', 'real directory', 'real/kept.txt file'], 'links are not followed');
});

test('list_dir leaves out what git ignores', async (t) => {
  const { root, scope } = await workspaceWith(t, [
    { path: 'repo/.gitignore', text: '*.log\nout/\n' },
    { path: 'repo/app.ts', text: 'x' },
    { path: 'repo/debug.log', text: 'x' },
    { path: 'repo/out/bundle.js', text: 'x' },
  ]);
  try {
    execFileSync('git', ['init', '--quiet', path.join(root, 'repo')], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const listed = async (args: ListDirArgs) => (await listDir(args, scope)).entries.map((entry) => entry.path);
  assert.deepEqual(await listed({ path: 'repo' }), ['repo/app.ts']);
  assert.deepEqual(await listed({ path: 'repo', include_ignored: true }), ['repo/app.ts', 'repo/debug.log', 'repo/out']);
});

test('search_text answers the recorded cases like the reference implementation', async (t) => {
  await replay(t, loadGolden('search-text'), (args: SearchTextArgs, scope) => searchText(args, scope), renderSearchText, (result) => result);
});

test('glob patterns', () => {
  const matches = (target: string, pattern: string) => matchesAnyGlob(target, [pattern]);
  // A bare name pattern applies to the file name at any depth.
  assert.ok(matches('readme.md', '*.md'));
  assert.ok(matches('docs/deep/readme.md', '*.md'));
  assert.ok(!matches('docs/readme.md.bak', '*.md'));
  // `**` spans directories, including none at all.
  assert.ok(matches('top.ts', '**/*.ts'));
  assert.ok(matches('a/b/c.ts', '**/*.ts'));
  assert.ok(matches('top.txt', '**/*'));
  assert.ok(matches('src/a/b/c.ts', 'src/**'));
  // As in the reference (fnmatch), a pattern that starts at the top may let `*` and `?` cross `/`.
  assert.ok(matches('src/a.ts', 'src/*.ts'));
  assert.ok(matches('src/deep/a.ts', 'src/*.ts'));
  assert.ok(matches('a1.ts', 'a?.ts'));
  assert.ok(matches('a/1.ts', 'a?1.ts'));
  assert.ok(!matches('b/a1.ts', 'a?1.ts'));
  // A pattern with a directory may start at any directory.
  assert.ok(matches('packages/web/src/a.ts', 'src/*.ts'));
  assert.ok(!matches('packages/websrc/a.ts', 'src/*.ts'));
  // Sets and alternatives.
  assert.ok(matches('x/file.tsx', '*.{ts,tsx}'));
  assert.ok(!matches('x/file.js', '*.{ts,tsx}'));
  assert.ok(matches('log3.txt', 'log[0-9].txt'));
  assert.ok(!matches('logx.txt', 'log[0-9].txt'));
  assert.ok(matches('logx.txt', 'log[!0-9].txt'));
  // Dots and other punctuation are literal.
  assert.ok(!matches('readmeXmd', 'readme.md'));
  assert.ok(matches('a+b(1).txt', 'a+b(1).txt'));
  assert.equal(matches('README.MD', '*.md'), process.platform === 'win32', 'case follows the platform');
});

test('files at the top of the workspace are listed', async (t) => {
  const { scope } = await workspaceWith(t, [
    { path: 'top.txt', text: 'x' },
    { path: 'src/a.ts', text: 'x' },
    { path: 'src/deep/b.ts', text: 'x' },
  ]);
  assert.deepEqual(paths(await listFiles({}, scope)), ['src/a.ts', 'src/deep/b.ts', 'top.txt']);
  assert.deepEqual(paths(await listFiles({ glob: '**/*.ts' }, scope)), ['src/a.ts', 'src/deep/b.ts']);
  assert.deepEqual(paths(await listFiles({ glob: 'src/*.ts' }, scope)), ['src/a.ts', 'src/deep/b.ts'], 'as the reference lists them');
});

test('hidden and dependency directories are skipped unless asked for', async (t) => {
  const { scope } = await workspaceWith(t, [
    { path: 'src/a.ts', text: 'needle' },
    { path: '.github/workflows/ci.yml', text: 'needle' },
    { path: 'node_modules/pkg/index.js', text: 'needle' },
    { path: 'src/.env', text: 'needle' },
  ]);
  assert.deepEqual(paths(await listFiles({}, scope)), ['src/a.ts']);
  assert.deepEqual(paths(await listFiles({ include_hidden: true }, scope)), [
    '.github/workflows/ci.yml',
    'src/.env',
    'src/a.ts',
  ]);
  assert.deepEqual(paths(await listFiles({ include_ignored: true }, scope)), ['node_modules/pkg/index.js', 'src/a.ts']);
  // Naming a hidden or excluded directory is asking for it.
  assert.deepEqual(paths(await listFiles({ path: '.github' }, scope)), ['.github/workflows/ci.yml']);
  assert.deepEqual(paths(await listFiles({ path: 'node_modules' }, scope)), ['node_modules/pkg/index.js']);

  const found = async (args: Partial<SearchTextArgs>) =>
    (await searchText({ query: 'needle', ...args }, scope)).matches.map((match) => match.path);
  assert.deepEqual(await found({}), ['src/a.ts']);
  assert.deepEqual(await found({ path: '.github' }), ['.github/workflows/ci.yml']);
  assert.deepEqual(await found({ path: 'src/.env' }), ['src/.env']);
});

test('a link out of the workspace is neither listed nor searched', async (t) => {
  const temp = await tempDir(t);
  await makeTree(temp, [
    { path: 'ws/inside.txt', text: 'needle inside\n' },
    { path: 'ws/real/kept.txt', text: 'needle kept\n' },
    { path: 'outside/secret.txt', text: 'needle secret\n' },
  ]);
  const root = path.join(temp, 'ws');
  await linkDirectory(path.join(temp, 'outside'), path.join(root, 'escape'));
  await linkDirectory(path.join(root, 'real'), path.join(root, 'alias'));
  const scope = await scopeFor(root);

  assert.deepEqual(paths(await listFiles({}, scope)), ['inside.txt', 'real/kept.txt']);
  const search = await searchText({ query: 'needle' }, scope);
  assert.deepEqual(
    search.matches.map((match) => match.path),
    ['inside.txt', 'real/kept.txt'],
    'linked directories are not walked, so nothing leaks and nothing is reported twice',
  );
  assert.ok(!JSON.stringify(search).includes('secret'));
  await assert.rejects(listFiles({ path: 'escape' }, scope), { code: 'SYMLINK_ESCAPE' });
  await assert.rejects(searchText({ query: 'needle', path: 'escape/secret.txt' }, scope), { code: 'PATH_OUTSIDE_WORKSPACE' });
});

test('git-ignored files are skipped, per repository', async (t) => {
  const { root, scope } = await workspaceWith(t, [
    { path: 'loose/notes.log', text: 'needle\n' },
    { path: 'repo/.gitignore', text: '*.log\nbuild-output/\n' },
    { path: 'repo/src/app.ts', text: 'needle\n' },
    { path: 'repo/src/debug.log', text: 'needle\n' },
    { path: 'repo/build-output/bundle.js', text: 'needle\n' },
    { path: 'repo/keep/.gitignore', text: '!important.log\n' },
    { path: 'repo/keep/important.log', text: 'needle\n' },
  ]);
  try {
    execFileSync('git', ['init', '--quiet', path.join(root, 'repo')], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const expected = ['loose/notes.log', 'repo/keep/important.log', 'repo/src/app.ts'];
  assert.deepEqual(paths(await listFiles({}, scope)), expected, 'only the repository applies its own rules');
  assert.deepEqual((await searchText({ query: 'needle' }, scope)).matches.map((match) => match.path), expected);
  assert.deepEqual(paths(await listFiles({ include_ignored: true }, scope)), [
    'loose/notes.log',
    'repo/build-output/bundle.js',
    'repo/keep/important.log',
    'repo/src/app.ts',
    'repo/src/debug.log',
  ]);
});

test('ignore rules apply when the walk starts below the repository root', async (t) => {
  const { root, scope } = await workspaceWith(t, [
    { path: 'repo/.gitignore', text: '*.log\n' },
    { path: 'repo/src/deep/app.ts', text: 'x' },
    { path: 'repo/src/deep/debug.log', text: 'x' },
    { path: 'repo/src/nested/.git', text: 'gitdir: ./nowhere\n' },
    { path: 'repo/src/nested/kept.log', text: 'x' },
    { path: 'repo/src/nested/more/also-kept.log', text: 'x' },
  ]);
  try {
    execFileSync('git', ['init', '--quiet', path.join(root, 'repo')], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  assert.deepEqual(
    paths(await listFiles({ path: 'repo/src' }, scope)),
    ['repo/src/deep/app.ts', 'repo/src/nested/kept.log', 'repo/src/nested/more/also-kept.log'],
    'a repository git cannot open hides nothing, and the one around it still applies its rules',
  );
});

test('a result limit keeps the shallowest files and says so', async (t) => {
  const { scope } = await workspaceWith(t, [
    { path: 'a/deep/1.txt', text: 'x' },
    { path: 'a/2.txt', text: 'x' },
    { path: 'b.txt', text: 'x' },
    { path: 'c.txt', text: 'x' },
  ]);
  const limited = await listFiles({ max_results: 3 }, scope);
  assert.deepEqual(paths(limited), ['a/2.txt', 'b.txt', 'c.txt']);
  assert.equal(limited.truncated, true);
  assert.deepEqual(limited.warnings, ['result limit reached']);
  assert.match(renderListFiles(limited), /… results truncated; narrow the path\/patterns or raise the entry limit\.$/);
});

test('files can be sorted by modification time', async (t) => {
  const { root, scope } = await workspaceWith(t, [
    { path: 'a.txt', text: 'x' },
    { path: 'b.txt', text: 'x' },
    { path: 'c.txt', text: 'x' },
  ]);
  await utimes(path.join(root, 'a.txt'), new Date('2024-03-01T00:00:00Z'), new Date('2024-03-01T00:00:00Z'));
  await utimes(path.join(root, 'b.txt'), new Date('2024-01-01T00:00:00Z'), new Date('2024-01-01T00:00:00Z'));
  await utimes(path.join(root, 'c.txt'), new Date('2024-02-01T00:00:00Z'), new Date('2024-02-01T00:00:00Z'));
  assert.deepEqual(paths(await listFiles({ sort: 'modified' }, scope)), ['b.txt', 'c.txt', 'a.txt']);
});

test('regular expressions accept the spellings models use', async (t) => {
  const { scope } = await workspaceWith(t, [{ path: 'code.py', text: 'def Load_Config(path):\n    return path\n' }]);
  const lines = async (query: string, options: Partial<SearchTextArgs> = {}) =>
    (await searchText({ query, regex: true, ...options }, scope)).matches.map((match) => `${match.line}:${match.column}`);
  assert.deepEqual(await lines('load_config', { case_sensitive: true }), []);
  assert.deepEqual(await lines('(?i)load_config', { case_sensitive: true }), ['1:5'], 'an inline flag overrides the option');
  assert.deepEqual(await lines('def (?P<name>\\w+)\\((?P<arg>\\w+)\\)'), ['1:1']);
  assert.deepEqual(await lines('(?P<word>path)\\W+return (?P=word)'), [], 'matching is line by line');
  assert.deepEqual(await lines('\\breturn\\s+\\w+$'), ['2:5']);
  await assert.rejects(searchText({ query: '(unclosed', regex: true }, scope), (error) => {
    assert.ok(error instanceof ToolFailure);
    assert.equal(error.code, 'INVALID_ARGUMENT');
    assert.match(error.message, /^Invalid regex: /);
    return true;
  });
});

test('search line numbers agree with read_file', async (t) => {
  // A form feed is not a line break for an editor or for read_file, so it must not be one here.
  const { scope } = await workspaceWith(t, [{ path: 'page.txt', text: 'one\ftwo\r\nthree\rneedle\n' }]);
  const [match] = (await searchText({ query: 'needle' }, scope)).matches;
  assert.equal(match?.line, 3);
  const read = await readFile({ path: 'page.txt', start_line: 3, max_lines: 1 }, scope.resolveExisting);
  assert.equal(read.content, 'needle\n');
});

test('long lines are clipped in previews and in context', async (t) => {
  const long = 'y'.repeat(900);
  const { scope } = await workspaceWith(t, [{ path: 'min.js', text: `${long}\nneedle ${long}\n${long}\n` }]);
  const [match] = (await searchText({ query: 'needle', context_lines: 1 }, scope)).matches;
  assert.ok(match);
  assert.equal(match.preview.length, 500);
  assert.ok(match.preview.endsWith(' ... [truncated]'));
  assert.equal(match.preview_truncated, true);
  assert.equal(match.preview_truncated_by, 'chars');
  assert.deepEqual([match.before[0]?.length, match.after[0]?.length], [500, 500]);
});

test('a search that runs out of time says so instead of claiming there are no matches', async (t) => {
  const { scope } = await workspaceWith(t, [
    { path: 'a.txt', text: 'needle\n' },
    { path: 'b.txt', text: 'needle\n' },
  ]);
  const complete = await searchText({ query: 'needle' }, scope);
  assert.equal(complete.timed_out, undefined, 'a search that finishes carries no time-limit fields');
  assert.equal('files_searched' in complete, false);

  const stopped = await searchText({ query: 'needle' }, scope, { timeLimitMs: 0 });
  assert.equal(stopped.timed_out, true);
  assert.equal(stopped.truncated, true);
  assert.equal(stopped.files_searched, 0);
  assert.equal(stopped.files_total, null, 'the limit was reached before the files were collected');
  assert.deepEqual(stopped.warnings, ['time limit of 0 s reached; not every file was searched']);
  const text = renderSearchText(stopped);
  assert.doesNotMatch(text, /^No matches found\.$/);
  assert.match(text, /^No matches in the files searched so far\./);
  assert.match(text, /search stopped at the 0 s limit: it was still collecting the files to search, so none were searched\./);
  assert.match(text, /list_dir first\.$/);
});

test('matches beyond the limit are still counted', async (t) => {
  const { scope } = await workspaceWith(t, [
    { path: 'a.txt', text: 'needle\nneedle\n' },
    { path: 'b.txt', text: 'needle\n' },
  ]);
  const result = await searchText({ query: 'needle', max_results: 2 }, scope);
  assert.deepEqual(result.matches.map((match) => `${match.path}:${match.line}`), ['a.txt:1', 'a.txt:2']);
  assert.equal(result.total_matches, 3);
  assert.equal(result.truncated, true);
  assert.match(renderSearchText(result), /… showing 2 of 3 matches; narrow the query\/path or raise max_results\.$/);
});
