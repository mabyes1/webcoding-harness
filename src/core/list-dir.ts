import type { Dirent } from 'node:fs';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { ToolFailure } from './errors.ts';
import { GitIgnore } from './git-ignore.ts';
import type { FileScope } from './list-files.ts';
import { EXCLUDED_NAMES, readDirectories } from './walk.ts';
import type { Workspace } from './workspace.ts';

export interface ListDirArgs {
  path?: string;
  /** Go below the directory itself, down to `max_depth` levels. */
  recursive?: boolean;
  max_depth?: number;
  max_entries?: number;
  include_hidden?: boolean;
  include_ignored?: boolean;
  sort?: 'name' | 'type' | 'modified';
}

export interface DirEntry {
  name: string;
  /** Relative to the workspace root. */
  path: string;
  absolute_path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size_bytes: number;
  modified: string;
  is_hidden: boolean;
  /** Always false: ignored entries are left out, not marked. Kept for the reference's result shape. */
  is_ignored: false;
  symlink_target?: string;
}

export interface ListDirResult {
  path: string;
  entries: DirEntry[];
  truncated: boolean;
  warnings: string[];
}

/**
 * The entries of a directory, and with `recursive` those of its subdirectories down to `max_depth`.
 *
 * Unlike `list_files` this shows directories, and it reads only the levels asked
 * for, so it stays fast at the top of a workspace of any size. Levels are read
 * one at a time, so when the entry limit cuts a listing short the shallow
 * entries are all there. Hidden, dependency and git-ignored entries are left out
 * below the directory named, as in `list_files`.
 */
export async function listDir(args: ListDirArgs, scope: FileScope): Promise<ListDirResult> {
  const resolved = await scope.resolveExisting(args.path ?? '.');
  if (!(await stat(resolved.path)).isDirectory()) {
    throw new ToolFailure('NOT_A_DIRECTORY', 'Path is not a directory.', { category: 'validation' });
  }
  const depthLimit = args.recursive ? (args.max_depth ?? 1) : 1;
  const maxEntries = args.max_entries ?? 1000;
  const includeHidden = args.include_hidden ?? false;
  const includeIgnored = args.include_ignored ?? false;
  const git = new GitIgnore(scope.workspace.root);

  const entries: DirEntry[] = [];
  let truncated = false;
  let level = [resolved.path];
  for (let depth = 1; level.length > 0 && !truncated; depth += 1) {
    const listings = await readDirectories(level);
    const children: { directory: string; child: Dirent; target: string }[] = [];
    for (const [index, directory] of level.entries()) {
      const listing = listings[index]!;
      await git.enter(directory, listing.some((child) => child.name === '.git'));
      for (const child of listing.sort((left, right) => (left.name < right.name ? -1 : 1))) {
        if (!includeHidden && child.name.startsWith('.')) continue;
        if (!includeIgnored && EXCLUDED_NAMES.has(child.name)) continue;
        children.push({ directory, child, target: path.join(directory, child.name) });
      }
    }
    const ignored = includeIgnored ? new Set<string>() : await git.ignored(children.map(({ target }) => target));
    const kept = children.filter(({ target }) => !ignored.has(target));
    const described = await Promise.all(kept.map(({ child, target }) => describe(scope.workspace, child, target)));

    const next: string[] = [];
    for (const [index, entry] of described.entries()) {
      if (entry === null) continue;
      entries.push(entry);
      if (entries.length >= maxEntries) {
        truncated = true;
        break;
      }
      if (depth < depthLimit && kept[index]!.child.isDirectory()) next.push(entry.absolute_path);
    }
    level = next;
  }

  const byPath = (left: DirEntry, right: DirEntry) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const order: Record<NonNullable<ListDirArgs['sort']>, (left: DirEntry, right: DirEntry) => number> = {
    name: byPath,
    type: (left, right) => (left.type < right.type ? -1 : left.type > right.type ? 1 : byPath(left, right)),
    modified: (left, right) =>
      left.modified < right.modified ? -1 : left.modified > right.modified ? 1 : byPath(left, right),
  };
  entries.sort(order[args.sort ?? 'name']);
  return {
    path: resolved.display,
    entries,
    truncated,
    warnings: truncated ? ['entry limit reached'] : [],
  };
}

/** Null for an entry that vanished, or a link that leads out of the workspace or nowhere. */
async function describe(workspace: Workspace, child: Dirent, target: string): Promise<DirEntry | null> {
  const info = await lstat(target).catch(() => null);
  if (info === null) return null;
  const entry: DirEntry = {
    name: child.name,
    path: workspace.display(target),
    absolute_path: target,
    type: child.isSymbolicLink() ? 'symlink' : child.isDirectory() ? 'directory' : child.isFile() ? 'file' : 'other',
    size_bytes: child.isDirectory() ? 0 : info.size,
    modified: info.mtime.toISOString(),
    is_hidden: child.name.startsWith('.'),
    is_ignored: false,
  };
  if (entry.type === 'symlink') {
    const resolved = await realpath(target).catch(() => null);
    if (resolved === null || !workspace.contains(resolved)) return null;
    const link = await readlink(target).catch(() => null);
    if (link !== null) entry.symlink_target = link;
  }
  return entry;
}
