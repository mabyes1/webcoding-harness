import { lstat, stat } from 'node:fs/promises';
import { ToolFailure } from './errors.ts';
import { matchesAnyGlob } from './glob.ts';
import { walkFiles, type WalkedFile } from './walk.ts';
import type { ResolvedPath, Workspace } from './workspace.ts';

/** Files whose size and time are looked up at the same time. */
const STAT_BATCH = 32;

export interface ListFilesArgs {
  path?: string;
  /** Glob patterns; a file is listed when it matches any of them. Defaults to every file. */
  patterns?: string[];
  /** A single pattern, used when `patterns` is absent. */
  glob?: string;
  exclude_patterns?: string[];
  include_hidden?: boolean;
  include_ignored?: boolean;
  max_results?: number;
  sort?: 'path' | 'modified';
}

export interface FileEntry {
  /** Relative to the workspace root. */
  path: string;
  absolute_path: string;
  type: 'file' | 'symlink';
  size_bytes: number;
  modified: string;
}

export interface ListFilesResult {
  path: string;
  files: FileEntry[];
  truncated: boolean;
  warnings: string[];
}

export interface FileScope {
  workspace: Workspace;
  resolveExisting(rawPath?: string): Promise<ResolvedPath>;
}

export async function listFiles(args: ListFilesArgs, scope: FileScope): Promise<ListFilesResult> {
  const resolved = await scope.resolveExisting(args.path ?? '.');
  if (!(await stat(resolved.path)).isDirectory()) {
    throw new ToolFailure('NOT_A_DIRECTORY', 'Path is not a directory.', { category: 'validation' });
  }
  const patterns = args.patterns?.length ? args.patterns : args.glob ? [args.glob] : ['**/*'];
  const excludePatterns = args.exclude_patterns ?? [];
  const maxResults = args.max_results ?? 5000;

  const files: FileEntry[] = [];
  let truncated = false;
  const walk = walkFiles(scope.workspace, resolved.path, {
    includeHidden: args.include_hidden ?? false,
    includeIgnored: args.include_ignored ?? false,
  });
  // Sizes and times are looked up a batch at a time; one file at a time takes a minute for 50,000 files.
  let batch: WalkedFile[] = [];
  const describeBatch = async () => {
    const infos = await Promise.all(batch.map((file) => lstat(file.path).catch(() => null)));
    for (const [index, info] of infos.entries()) {
      if (info === null) continue;
      const file = batch[index]!;
      files.push({
        path: file.display,
        absolute_path: file.path,
        type: file.isSymlink ? 'symlink' : 'file',
        size_bytes: info.size,
        modified: info.mtime.toISOString(),
      });
      if (files.length >= maxResults) {
        truncated = true;
        break;
      }
    }
    batch = [];
  };
  for await (const file of walk) {
    if (!matchesAnyGlob(file.display, patterns) || matchesAnyGlob(file.display, excludePatterns)) continue;
    batch.push(file);
    if (batch.length < STAT_BATCH) continue;
    await describeBatch();
    if (truncated) break;
  }
  if (!truncated) await describeBatch();
  const byPath = (left: FileEntry, right: FileEntry) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  files.sort(
    args.sort === 'modified'
      ? (left, right) => (left.modified < right.modified ? -1 : left.modified > right.modified ? 1 : byPath(left, right))
      : byPath,
  );
  return {
    path: resolved.display,
    files,
    truncated,
    warnings: truncated ? ['result limit reached'] : [],
  };
}
