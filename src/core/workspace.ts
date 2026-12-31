import { lstat, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isMissing, ToolFailure } from './errors.ts';

export interface ResolvedPath {
  /** Relative to the workspace root, with forward slashes; `.` is the root itself. */
  display: string;
  /** Absolute, with symlinks resolved. For a file that does not exist yet, where it would be created. */
  path: string;
  existed: boolean;
}

const IS_WINDOWS = path.sep === '\\';
const DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;
const SEPARATORS = IS_WINDOWS ? /[\\/]/ : /\//;

export function isInside(target: string, parent: string): boolean {
  const relative = path.relative(parent, target);
  if (relative === '') return true;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** `target` relative to `root` with forward slashes, or the absolute path when it is not under `root`. */
export function displayPath(target: string, root: string): string {
  if (!isInside(target, root)) {
    return target.split(path.sep).join('/');
  }
  return path.relative(root, target).split(path.sep).join('/') || '.';
}

/**
 * One directory tree the server is allowed to touch.
 *
 * Every path a tool receives goes through here. The rule that keeps a request
 * inside the tree is always the same: resolve symlinks first, then check that
 * the real location is under the real root. Checking the text of a path is
 * never enough, because a link inside the tree can point anywhere.
 */
export class Workspace {
  readonly root: string;

  private constructor(root: string) {
    this.root = root;
  }

  static async open(root: string): Promise<Workspace> {
    let resolved: string;
    try {
      resolved = await realpath(path.resolve(root));
    } catch (error) {
      if (!isMissing(error)) throw error;
      throw new ToolFailure('INVALID_ARGUMENT', `Workspace root does not exist: ${root}`, {
        category: 'validation',
      });
    }
    if (!(await stat(resolved)).isDirectory()) {
      throw new ToolFailure('INVALID_ARGUMENT', 'Workspace root must be a directory.', {
        category: 'validation',
      });
    }
    // A whole drive or a whole home directory is never a deliberate workspace.
    const home = await realpath(os.homedir()).catch(() => os.homedir());
    if (path.parse(resolved).root === resolved || path.relative(home, resolved) === '') {
      throw new ToolFailure('INVALID_ARGUMENT', `A whole drive or home folder cannot be a workspace: ${resolved}. Choose a folder inside it.`, { category: 'security' });
    }
    return new Workspace(resolved);
  }

  contains(target: string): boolean {
    return isInside(target, this.root);
  }

  display(target: string): string {
    return displayPath(target, this.root);
  }

  /** Resolve a path that must already exist. Relative paths start at `base`. */
  async resolveExistingAt(base: string, rawPath = '.'): Promise<ResolvedPath> {
    const { parts, wasAbsolute } = await this.normalizeInput(rawPath || '.');
    const validBase = await this.validateBase(base);
    const candidate = path.join(wasAbsolute ? this.root : validBase, ...parts);
    let resolved: string;
    try {
      resolved = await realpath(candidate);
    } catch (error) {
      if (!isMissing(error)) throw error;
      throw new ToolFailure('NOT_FOUND', `Path not found: ${rawPath}`, {
        category: 'not_found',
        details: {
          requested_path: rawPath,
          base: this.display(validBase),
          attempted_path: this.display(candidate),
          recovery_hint: 'Check get_default_cwd or use the path relative to the reported base.',
        },
      });
    }
    if (!this.contains(resolved)) {
      const code = (await isSymlink(candidate)) ? 'SYMLINK_ESCAPE' : 'PATH_OUTSIDE_WORKSPACE';
      throw new ToolFailure(code, 'Path escapes the configured workspace.', { category: 'security' });
    }
    return { display: this.display(resolved), path: resolved, existed: true };
  }

  /** Resolve a path that is about to be written. It may not exist yet, and neither may its parent directories. */
  async resolveForWriteAt(base: string, rawPath: string): Promise<ResolvedPath> {
    const { parts, wasAbsolute } = await this.normalizeInput(rawPath);
    if (parts.length === 0) {
      throw new ToolFailure('INVALID_ARGUMENT', 'Invalid write target.', { category: 'validation' });
    }
    const validBase = await this.validateBase(base);
    const candidate = path.join(wasAbsolute ? this.root : validBase, ...parts);

    // lstat sees a symlink even when its target is missing, so a dangling link is caught here too.
    if (await exists(candidate, lstat)) {
      const resolved = await realpath(candidate).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });
      if (resolved === null || !this.contains(resolved)) {
        throw new ToolFailure('SYMLINK_ESCAPE', 'Path escapes the configured workspace.', { category: 'security' });
      }
      return { display: this.display(resolved), path: resolved, existed: true };
    }

    // Walk up to the nearest directory that exists; that one decides whether the write stays inside.
    const missing: string[] = [];
    let parent = path.dirname(candidate);
    while (!(await exists(parent, stat))) {
      missing.unshift(path.basename(parent));
      if (path.relative(this.root, parent) === '' || path.dirname(parent) === parent) break;
      parent = path.dirname(parent);
    }
    let resolvedParent: string;
    try {
      resolvedParent = await realpath(parent);
    } catch (error) {
      if (!isMissing(error)) throw error;
      throw new ToolFailure('NOT_FOUND', `Parent directory not found: ${rawPath}`, { category: 'not_found' });
    }
    if (!this.contains(resolvedParent)) {
      throw new ToolFailure('PATH_OUTSIDE_WORKSPACE', 'Path escapes the configured workspace.', {
        category: 'security',
      });
    }
    const target = path.join(resolvedParent, ...missing, path.basename(candidate));
    return { display: this.display(target), path: target, existed: false };
  }

  /** The directory relative paths start from. It is stored state, so it is re-checked on every use. */
  private async validateBase(base: string): Promise<string> {
    let resolved: string;
    try {
      resolved = await realpath(base);
    } catch (error) {
      if (!isMissing(error)) throw error;
      throw new ToolFailure('NOT_FOUND', 'Default cwd path no longer exists.', { category: 'not_found' });
    }
    if (!(await stat(resolved)).isDirectory()) {
      throw new ToolFailure('NOT_A_DIRECTORY', 'Default cwd is not a directory.', { category: 'validation' });
    }
    if (!this.contains(resolved)) {
      throw new ToolFailure('PATH_OUTSIDE_WORKSPACE', 'Default cwd escapes the configured workspace.', {
        category: 'security',
      });
    }
    return resolved;
  }

  /**
   * Turn caller input into path segments under the root or the base.
   *
   * An absolute path is accepted only when its real location is inside the
   * workspace, so a client may pass `D:\work\project\file` back as it was
   * reported. Everything else must be relative and may not climb with `..`.
   */
  private async normalizeInput(rawPath: string): Promise<{ parts: string[]; wasAbsolute: boolean }> {
    if (typeof rawPath !== 'string' || rawPath === '') {
      throw new ToolFailure('INVALID_ARGUMENT', 'Path must be a non-empty string.', { category: 'validation' });
    }
    if (rawPath.includes('\0')) {
      throw new ToolFailure('INVALID_ARGUMENT', 'Path contains a NUL byte.', { category: 'validation' });
    }
    const trimmed = rawPath.trim();
    if (isAbsoluteInput(trimmed)) {
      const resolved = await realpathOfExistingPart(trimmed).catch(() => {
        throw new ToolFailure('INVALID_ARGUMENT', 'Absolute path could not be normalized safely.', {
          category: 'validation',
        });
      });
      if (!this.contains(resolved)) {
        throw new ToolFailure('ABSOLUTE_PATH_DENIED', 'Absolute path escapes the configured workspace.', {
          category: 'security',
        });
      }
      return { parts: segments(path.relative(this.root, resolved)), wasAbsolute: true };
    }
    if (looksRooted(rawPath)) {
      throw new ToolFailure('ABSOLUTE_PATH_DENIED', 'Absolute paths are denied.', { category: 'security' });
    }
    const parts = segments(rawPath);
    if (parts.includes('..')) {
      throw new ToolFailure('PATH_OUTSIDE_WORKSPACE', 'Path escapes the configured workspace.', {
        category: 'security',
      });
    }
    // On Windows a colon inside a name selects another drive (`C:name`) or an alternate data stream.
    if (IS_WINDOWS && parts.some((part) => part.includes(':'))) {
      throw new ToolFailure('INVALID_ARGUMENT', "Path segments may not contain ':'.", { category: 'validation' });
    }
    return { parts, wasAbsolute: false };
  }
}

function segments(text: string): string[] {
  return text.split(SEPARATORS).filter((part) => part !== '' && part !== '.');
}

function isAbsoluteInput(text: string): boolean {
  return IS_WINDOWS ? DRIVE_PREFIX.test(text) || /^[\\/]{2}/.test(text) : text.startsWith('/');
}

/** Starts at some root without being a full absolute path for this platform, e.g. `\Windows` or `C:\x` on Linux. */
function looksRooted(text: string): boolean {
  return text.startsWith('/') || DRIVE_PREFIX.test(text) || (IS_WINDOWS && text.startsWith('\\'));
}

/** Resolve symlinks in the part of `target` that exists and keep the rest as written. */
async function realpathOfExistingPart(target: string): Promise<string> {
  const missing: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    try {
      return path.join(await realpath(current), ...missing);
    } catch (error) {
      if (!isMissing(error)) throw error;
      const parent = path.dirname(current);
      if (parent === current) {
        return path.join(current, ...missing);
      }
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

async function exists(target: string, probe: (target: string) => Promise<unknown>): Promise<boolean> {
  try {
    await probe(target);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function isSymlink(target: string): Promise<boolean> {
  try {
    return (await lstat(target)).isSymbolicLink();
  } catch {
    return false;
  }
}
