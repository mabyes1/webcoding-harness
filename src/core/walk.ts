import type { Dirent } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { GitIgnore } from './git-ignore.ts';
import type { Workspace } from './workspace.ts';

/** Directories that are never worth listing or searching unless the caller asks for ignored files. */
export const EXCLUDED_NAMES: ReadonlySet<string> = new Set([
  '.git',
  '.reference',
  'node_modules',
  'target',
  'dist',
  'build',
  '.venv',
  'venv',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '__pycache__',
]);

export interface WalkOptions {
  /** Include names starting with a dot. */
  includeHidden: boolean;
  /** Include git-ignored paths and the directories in `EXCLUDED_NAMES`. */
  includeIgnored: boolean;
}

export interface WalkedFile {
  /** Absolute path. */
  path: string;
  /** Relative to the workspace root, forward slashes. */
  display: string;
  /** A link to a file. Links to directories are not followed and not reported. */
  isSymlink: boolean;
}

/**
 * Every file under `start`, one directory level at a time, names in sorted order.
 *
 * Level order means a result limit keeps the shallow files, and each level
 * needs only one git call per repository to drop ignored paths. The hidden and
 * excluded-name rules apply below `start` only: a directory the caller named
 * explicitly is always walked, even if it is `.github` or `dist`.
 */
export async function* walkFiles(
  workspace: Workspace,
  start: string,
  options: WalkOptions,
): AsyncGenerator<WalkedFile> {
  if (!(await stat(start)).isDirectory()) {
    yield { path: start, display: workspace.display(start), isSymlink: false };
    return;
  }
  const git = new GitIgnore(workspace.root);
  let level = [start];
  while (level.length > 0) {
    const listings = await readDirectories(level);
    const files: WalkedFile[] = [];
    const directories: string[] = [];
    for (const [index, directory] of level.entries()) {
      const children = listings[index]!;
      await git.enter(directory, children.some((child) => child.name === '.git'));
      for (const child of children.sort((left, right) => (left.name < right.name ? -1 : 1))) {
        if (!options.includeHidden && child.name.startsWith('.')) continue;
        if (!options.includeIgnored && EXCLUDED_NAMES.has(child.name)) continue;
        const target = path.join(directory, child.name);
        if (child.isDirectory()) {
          directories.push(target);
        } else if (child.isSymbolicLink()) {
          if (await linksToFileInside(workspace, target)) {
            files.push({ path: target, display: workspace.display(target), isSymlink: true });
          }
        } else if (child.isFile()) {
          files.push({ path: target, display: workspace.display(target), isSymlink: false });
        }
      }
    }
    const ignored = options.includeIgnored
      ? new Set<string>()
      : await git.ignored([...directories, ...files.map((file) => file.path)]);
    for (const file of files) {
      if (!ignored.has(file.path)) yield file;
    }
    level = directories.filter((directory) => !ignored.has(directory));
  }
}

/** Directories read at the same time. One at a time is about eight times slower on a tree of 50,000 directories. */
const READ_WIDTH = 16;

/** The entries of each directory, in the order given. A directory that cannot be read counts as empty. */
export async function readDirectories(directories: readonly string[]): Promise<Dirent[][]> {
  const listings = new Array<Dirent[]>(directories.length);
  let next = 0;
  const reader = async () => {
    while (next < directories.length) {
      const index = next++;
      listings[index] = await readdir(directories[index]!, { withFileTypes: true }).catch(() => []);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_WIDTH, directories.length) }, reader));
  return listings;
}

/** A link is reported only when it leads to a regular file that is itself inside the workspace. */
async function linksToFileInside(workspace: Workspace, link: string): Promise<boolean> {
  try {
    const target = await realpath(link);
    return workspace.contains(target) && (await stat(target)).isFile();
  } catch {
    return false;
  }
}
