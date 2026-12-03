import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { patchBaselines } from './apply-patch.ts';
import { ToolFailure } from './errors.ts';
import { unifiedDiff } from './line-diff.ts';
import { DEFAULT_MAX_LINES, truncateTextHead } from './text.ts';
import { isInside, type ResolvedPath, type Workspace } from './workspace.ts';

const GIT_TIMEOUT_MS = 10_000;

export interface GitScope {
  workspace: Workspace;
  resolveExisting(rawPath?: string): Promise<ResolvedPath>;
  resolveForWrite(rawPath: string): Promise<ResolvedPath>;
}

/**
 * The nearest directory at or above `start` that holds a `.git`, without ever
 * leaving the workspace. A repository that merely contains the workspace is
 * deliberately not found: its history and file names are outside what the
 * caller was given access to.
 */
export async function findRepository(start: string, workspaceRoot: string): Promise<string | null> {
  let current = start;
  while (isInside(current, workspaceRoot)) {
    if (await stat(path.join(current, '.git')).then(() => true, () => false)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

interface GitOutput {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

/** Run a read-only git command in `repository`. */
function runGit(repository: string, args: readonly string[]): Promise<GitOutput> {
  const subcommand = args.find((arg) => !arg.startsWith('-')) ?? 'git';
  return new Promise((resolve, reject) => {
    // `core.quotepath=false` keeps non-ASCII file names readable instead of octal-escaped.
    const child = spawn('git', ['-c', 'core.quotepath=false', '-C', repository, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // Inspection must not refresh the index: that takes a lock an editor or another git may be holding.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(
        new ToolFailure('GIT_TIMEOUT', `git ${subcommand} timed out after ${GIT_TIMEOUT_MS / 1000} seconds.`, {
          category: 'runtime',
          retryable: true,
          details: { subcommand, timeout_seconds: GIT_TIMEOUT_MS / 1000 },
        }),
      );
    }, GIT_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        error.code === 'ENOENT'
          ? new ToolFailure('GIT_ERROR', 'git executable not found.', { category: 'runtime' })
          : error,
      );
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8') });
    });
  });
}

/** The repository for a path that exists: the path itself when it is a directory, otherwise its parent. */
async function repositoryOf(target: string, workspace: Workspace): Promise<string | null> {
  const isDirectory = await stat(target).then((info) => info.isDirectory(), () => false);
  return findRepository(isDirectory ? target : path.dirname(target), workspace.root);
}

const posix = (target: string) => target.split(path.sep).join('/');

// --- status ---------------------------------------------------------------------------------

export interface GitStatusArgs {
  path?: string;
  include_untracked?: boolean;
  max_entries?: number;
}

export interface GitStatusEntry {
  /** Relative to the repository root. */
  path: string;
  /** Where a renamed or copied file came from. */
  original_path: string | null;
  /** One letter each, as in `git status --short`: `M`, `A`, `D`, `R`, `?`, or a space. */
  index_status: string;
  worktree_status: string;
}

export interface GitStatusResult {
  is_repo: boolean;
  branch?: string;
  head?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  clean: boolean;
  entries: GitStatusEntry[];
  truncated: boolean;
  warnings?: string[];
}

export async function gitStatus(args: GitStatusArgs, scope: GitScope): Promise<GitStatusResult> {
  const resolved = await scope.resolveExisting(args.path ?? '.');
  const maxEntries = args.max_entries ?? 1000;
  const repository = await repositoryOf(resolved.path, scope.workspace);
  if (repository === null) {
    return { is_repo: false, clean: true, entries: [], truncated: false, warnings: [] };
  }
  const statusArgs = ['status', '--porcelain=v1', '-z', '-b'];
  if (args.include_untracked === false) {
    statusArgs.push('--untracked-files=no');
  }
  const completed = await runGit(repository, statusArgs);
  if (completed.code !== 0) {
    throw new ToolFailure('GIT_ERROR', completed.stderr.trim() || 'git status failed', { category: 'runtime' });
  }

  const records = completed.stdout.toString('utf8').split('\0');
  let branch = { name: '', upstream: '', ahead: 0, behind: 0 };
  const entries: GitStatusEntry[] = [];
  let total = 0;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    if (record === '') continue;
    if (record.startsWith('## ')) {
      branch = parseBranchLine(record.slice(3));
      continue;
    }
    const indexStatus = record[0]!;
    const worktreeStatus = record[1]!;
    let original: string | null = null;
    // With -z a rename or copy is two records, the new path and then the old one; there is no " -> ".
    if ('RC'.includes(indexStatus) || 'RC'.includes(worktreeStatus)) {
      original = records[index + 1] ?? null;
      index += 1;
    }
    total += 1;
    if (entries.length < maxEntries) {
      entries.push({
        path: record.slice(3),
        original_path: original,
        index_status: indexStatus,
        worktree_status: worktreeStatus,
      });
    }
  }
  const head = await runGit(repository, ['rev-parse', 'HEAD']);
  return {
    is_repo: true,
    branch: branch.name,
    head: head.code === 0 ? head.stdout.toString('utf8').trim() : '',
    upstream: branch.upstream,
    ahead: branch.ahead,
    behind: branch.behind,
    clean: entries.length === 0,
    entries,
    truncated: total > maxEntries,
  };
}

/** Parse the `-b` header, e.g. `main...origin/main [ahead 1, behind 2]`. */
function parseBranchLine(line: string): { name: string; upstream: string; ahead: number; behind: number } {
  let name = line;
  let upstream = '';
  const dots = line.indexOf('...');
  if (dots !== -1) {
    name = line.slice(0, dots);
    upstream = line.slice(dots + 3).split(' ', 1)[0] ?? '';
  }
  const meta = /\[(.*?)\]/.exec(line)?.[1] ?? '';
  return {
    name: name.trim(),
    upstream: upstream.trim(),
    ahead: Number(/ahead (\d+)/.exec(meta)?.[1] ?? 0),
    behind: Number(/behind (\d+)/.exec(meta)?.[1] ?? 0),
  };
}

// --- diff -----------------------------------------------------------------------------------

export interface GitDiffArgs {
  path?: string;
  paths?: string[];
  staged?: boolean;
  unstaged?: boolean;
  context_lines?: number;
  max_bytes?: number;
}

export interface GitDiffFile {
  path: string;
  status: 'modified' | 'added' | 'deleted';
  binary: boolean;
}

export interface GitDiffResult {
  diff: string;
  files: GitDiffFile[];
  truncated: boolean;
  truncated_by: 'lines' | 'bytes' | null;
  output_lines: number;
  output_bytes: number;
  warnings: string[];
}

export async function gitDiff(args: GitDiffArgs, scope: GitScope): Promise<GitDiffResult> {
  const maxBytes = args.max_bytes ?? 262_144;
  const target = await diffTarget(args, scope);
  let combined = Buffer.alloc(0);
  if (target !== null) {
    const base = ['diff', `--unified=${args.context_lines ?? 3}`];
    const filters = target.filters.length > 0 ? ['--', ...target.filters] : [];
    const runs: string[][] = [];
    if (args.unstaged ?? true) runs.push([...base, ...filters]);
    if (args.staged ?? false) runs.push([...base, '--cached', ...filters]);
    for (const run of runs) {
      const completed = await runGit(target.repository, run);
      if (completed.code !== 0 && completed.code !== 1) {
        throw new ToolFailure('GIT_ERROR', completed.stderr, { category: 'runtime' });
      }
      const needsNewline = combined.length > 0 && completed.stdout.length > 0 && combined.at(-1) !== 0x0a;
      combined = Buffer.concat([combined, ...(needsNewline ? [Buffer.from('\n')] : []), completed.stdout]);
    }
  } else {
    combined = Buffer.from(await patchedDiff(args, scope), 'utf8');
  }
  const truncation = truncateTextHead(combined.toString('utf8'), { maxLines: DEFAULT_MAX_LINES, maxBytes });
  const warnings: string[] = [];
  if (target === null) warnings.push('non-git diff fallback');
  if (truncation.truncated) warnings.push('diff truncated');
  return {
    diff: truncation.content,
    files: parseDiffFiles(truncation.content),
    truncated: truncation.truncated,
    truncated_by: truncation.truncatedBy,
    output_lines: truncation.outputLines,
    output_bytes: truncation.outputBytes,
    warnings,
  };
}

/**
 * Outside a repository: what apply_patch changed since this server started,
 * each file against its content before the first patch, for the requested paths.
 */
async function patchedDiff(args: GitDiffArgs, scope: GitScope): Promise<string> {
  const requested = [...(args.path === undefined ? [] : [args.path]), ...(args.paths ?? [])];
  const filters: string[] = [];
  for (const rawPath of requested.length > 0 ? requested : ['.']) {
    const resolved = await scope.resolveExisting(rawPath).catch((error: unknown) => {
      if (error instanceof ToolFailure && error.code === 'NOT_FOUND') return scope.resolveForWrite(rawPath);
      throw error;
    });
    filters.push(resolved.display);
  }
  const chunks: string[] = [];
  const changed = [...patchBaselines(scope.workspace.root)].sort(([left], [right]) => left.localeCompare(right));
  for (const [file, before] of changed) {
    if (!filters.some((filter) => filter === '.' || file === filter || file.startsWith(`${filter}/`))) continue;
    const after = await readFile(path.join(scope.workspace.root, ...file.split('/')), 'utf8').catch(() => null);
    chunks.push(unifiedDiff(before, after, file, args.context_lines ?? 3));
  }
  return chunks.join('');
}

/** The single repository the requested paths belong to, with those paths relative to it. Null outside any repository. */
async function diffTarget(
  args: GitDiffArgs,
  scope: GitScope,
): Promise<{ repository: string; filters: string[] } | null> {
  const requested = [...(args.path === undefined ? [] : [args.path]), ...(args.paths ?? [])];
  if (requested.length === 0) requested.push('.');
  let repository: string | null = null;
  const filters: string[] = [];
  for (const rawPath of requested) {
    // A deleted file no longer resolves as existing, but its diff is exactly what the caller wants.
    const resolved = await scope.resolveExisting(rawPath).catch((error: unknown) => {
      if (error instanceof ToolFailure && error.code === 'NOT_FOUND') return scope.resolveForWrite(rawPath);
      throw error;
    });
    const found = resolved.existed
      ? await repositoryOf(resolved.path, scope.workspace)
      : await findRepository(path.dirname(resolved.path), scope.workspace.root);
    if (found === null) return null;
    if (repository !== null && path.relative(repository, found) !== '') {
      throw new ToolFailure('INVALID_ARGUMENT', 'A single Git tool call cannot span multiple repositories.', {
        category: 'validation',
        details: { paths: requested },
      });
    }
    repository = found;
    const relative = posix(path.relative(found, resolved.path));
    if (relative !== '') filters.push(relative);
  }
  return repository === null ? null : { repository, filters };
}

function parseDiffFiles(diff: string): GitDiffFile[] {
  const files: GitDiffFile[] = [];
  let current: GitDiffFile | undefined;
  for (const line of diff.split(/\r\n|\r|\n/)) {
    if (line.startsWith('diff --git ')) {
      current = { path: diffHeaderPath(line.slice('diff --git '.length)), status: 'modified', binary: false };
      files.push(current);
    } else if (current && line.startsWith('new file mode')) {
      current.status = 'added';
    } else if (current && line.startsWith('deleted file mode')) {
      current.status = 'deleted';
    } else if (current && line.startsWith('Binary files')) {
      current.binary = true;
    }
  }
  return files;
}

/** The new path from `a/<old> b/<new>`. File names may contain spaces, so splitting on spaces is not enough. */
function diffHeaderPath(header: string): string {
  const middle = (header.length - 1) / 2;
  const left = header.slice(0, middle);
  const right = header.slice(middle + 1);
  if (Number.isInteger(middle) && left.slice(2) === right.slice(2)) {
    return right.slice(2);
  }
  const split = header.lastIndexOf(' b/');
  return split === -1 ? header : header.slice(split + 3);
}

// --- log ------------------------------------------------------------------------------------

export interface GitLogArgs {
  path?: string;
  ref?: string;
  max_count?: number;
  skip?: number;
}

export interface GitCommit {
  hash: string;
  short_hash: string;
  author_name: string;
  author_email: string;
  author_date: string;
  subject: string;
}

export interface GitLogResult {
  is_repo: boolean;
  ref?: string;
  path?: string;
  max_count?: number;
  skip?: number;
  commits: GitCommit[];
  truncated: boolean;
  warnings: string[];
  /** The exact call that returns the next page. */
  next_action?: { tool: 'git_log'; arguments: Record<string, unknown> };
}

export async function gitLog(args: GitLogArgs, scope: GitScope): Promise<GitLogResult> {
  const requestedPath = args.path ?? '.';
  const resolved = await scope.resolveExisting(requestedPath);
  const repository = await repositoryOf(resolved.path, scope.workspace);
  if (repository === null) {
    return { is_repo: false, commits: [], truncated: false, warnings: [] };
  }
  const ref = args.ref ?? 'HEAD';
  // A revision starting with `-` would be read by git as an option.
  if (ref === '' || ref.startsWith('-') || /[\0\r\n]/.test(ref)) {
    throw new ToolFailure('INVALID_ARGUMENT', 'Invalid git revision.', { category: 'validation' });
  }
  const maxCount = args.max_count ?? 20;
  const skip = args.skip ?? 0;
  const filter = posix(path.relative(repository, resolved.path));
  const completed = await runGit(repository, [
    'log',
    // One more than asked for, to learn whether another page exists.
    `--max-count=${maxCount + 1}`,
    `--skip=${skip}`,
    '--date=iso-strict',
    '--pretty=format:%H%x1f%h%x1f%an%x1f%ae%x1f%ad%x1f%s%x1e',
    ref,
    ...(filter === '' ? [] : ['--', filter]),
  ]);
  if (completed.code !== 0) {
    throw new ToolFailure('GIT_ERROR', completed.stderr.trim() || 'git log failed', { category: 'runtime' });
  }
  const commits: GitCommit[] = [];
  for (const record of completed.stdout.toString('utf8').split('\x1e')) {
    const fields = record.replace(/^\n+|\n+$/g, '').split('\x1f');
    if (fields.length < 6 || !fields[0]) continue;
    commits.push({
      hash: fields[0],
      short_hash: fields[1]!,
      author_name: fields[2]!,
      author_email: fields[3]!,
      author_date: fields[4]!,
      subject: fields[5]!,
    });
  }
  const truncated = commits.length > maxCount;
  const result: GitLogResult = {
    is_repo: true,
    ref,
    path: resolved.display,
    max_count: maxCount,
    skip,
    commits: commits.slice(0, maxCount),
    truncated,
    warnings: truncated ? ['commit limit reached'] : [],
  };
  if (truncated) {
    result.next_action = {
      tool: 'git_log',
      arguments: { path: requestedPath, ref, max_count: maxCount, skip: skip + maxCount },
    };
  }
  return result;
}
