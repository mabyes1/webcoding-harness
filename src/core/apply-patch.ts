import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { isMissing, ToolFailure } from './errors.ts';
import { applyUpdateHunks, parsePatch } from './patch.ts';
import type { ResolvedPath, Workspace } from './workspace.ts';

const TEMP_PREFIX = '.webcoding-patch-';
const BACKUP_PREFIX = '.webcoding-backup-';

export interface ApplyPatchArgs {
  patch: string;
  /** Check that the patch applies, and report what it would do, without writing anything. */
  dry_run?: boolean;
}

export interface AffectedFile {
  /** Relative to the workspace root. */
  path: string;
  old_path?: string;
  operation: 'add' | 'delete' | 'update' | 'move';
}

export interface ApplyPatchResult {
  dry_run: boolean;
  clean: true;
  /** The default cwd the patch paths were read against, relative to the workspace root. */
  base: string;
  /** One line per file, in the style of `git status --short`. */
  summary: string;
  affected_files: AffectedFile[];
  additions: number;
  removals: number;
  warnings: string[];
}

export interface PatchScope {
  workspace: Workspace;
  /** Absolute default cwd. */
  cwd: string;
  resolveExisting(rawPath?: string): Promise<ResolvedPath>;
  resolveForWrite(rawPath: string): Promise<ResolvedPath>;
}

/** What a file looked like when the patch was planned. Checked again before anything is replaced. */
interface Baseline {
  data: Buffer | null;
  mode: number | null;
  digest: string | null;
}

/** One file the patch will write (`content` set) or remove (`content` null). */
export interface StagedFile {
  display: string;
  path: string;
  content: string | null;
  baseline: Baseline;
  mode: number | null;
}

const invalid = (message: string) => new ToolFailure('PATCH_FAILED', message, { category: 'validation' });
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const countLines = (text: string) => (text === '' ? 0 : text.split(/\r\n|\r|\n/).length - (/[\r\n]$/.test(text) ? 1 : 0));

/** Patches are applied one at a time, so two calls editing the same file cannot interleave. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Each file's content before this server first patched it (null: it did not
 * exist), per workspace root, for as long as the server runs. Outside a git
 * repository this is what git_diff compares against.
 */
const baselines = new Map<string, Map<string, string | null>>();

export function patchBaselines(workspaceRoot: string): ReadonlyMap<string, string | null> {
  return baselines.get(workspaceRoot) ?? new Map();
}

function recordBaselines(workspaceRoot: string, changes: Iterable<StagedFile>): void {
  let known = baselines.get(workspaceRoot);
  if (!known) {
    known = new Map();
    baselines.set(workspaceRoot, known);
  }
  for (const change of changes) {
    if (!known.has(change.display)) known.set(change.display, change.baseline.data?.toString('utf8') ?? null);
  }
}

export function applyPatch(args: ApplyPatchArgs, scope: PatchScope): Promise<ApplyPatchResult> {
  const run = queue.then(() => applyPatchNow(args, scope));
  queue = run.catch(() => undefined);
  return run;
}

async function applyPatchNow(args: ApplyPatchArgs, scope: PatchScope): Promise<ApplyPatchResult> {
  const { workspace } = scope;
  const staged = new Map<string, StagedFile>();
  const affected: AffectedFile[] = [];
  const summaries: string[] = [];
  let additions = 0;
  let removals = 0;

  // Plan every change in memory first. Nothing touches the disk until the whole patch is known to apply.
  for (const operation of parsePatch(args.patch)) {
    if (operation.kind === 'add') {
      const target = await scope.resolveForWrite(operation.path);
      if (target.existed) {
        throw invalid('Cannot add file that already exists.');
      }
      staged.set(target.display, {
        display: target.display,
        path: target.path,
        content: operation.content,
        baseline: { data: null, mode: null, digest: null },
        mode: null,
      });
      affected.push({ path: target.display, operation: 'add' });
      summaries.push(`A ${target.display}`);
      additions += countLines(operation.content);
      continue;
    }

    const source = await scope.resolveExisting(operation.path);
    const prior = staged.get(source.display);
    if (operation.kind === 'delete') {
      const baseline = prior?.baseline ?? (await capture(source.path, 'Cannot delete a directory.'));
      staged.set(source.display, { display: source.display, path: source.path, content: null, baseline, mode: baseline.mode });
      affected.push({ path: source.display, operation: 'delete' });
      summaries.push(`D ${source.display}`);
      removals += countLines((baseline.data ?? Buffer.alloc(0)).toString('latin1'));
      continue;
    }

    if (prior && prior.content === null) {
      throw invalid('Cannot update a deleted file.');
    }
    const baseline = prior?.baseline ?? (await capture(source.path, 'Cannot update a directory.'));
    // A second section for the same file continues from the first one's result.
    const before = prior?.content ?? decode(baseline, source.display);
    const updated = applyUpdateHunks(before, operation.hunks, source.display);
    for (const hunk of operation.hunks) {
      for (const line of hunk.lines) {
        if (line.startsWith('+')) additions += 1;
        else if (line.startsWith('-')) removals += 1;
      }
    }
    const mode = prior ? prior.mode : baseline.mode;
    if (operation.moveTo === null) {
      staged.set(source.display, { display: source.display, path: source.path, content: updated, baseline, mode });
      affected.push({ path: source.display, operation: 'update' });
      summaries.push(`M ${source.display}`);
      continue;
    }
    const destination = await scope.resolveForWrite(operation.moveTo);
    const sameFile = destination.display === source.display;
    if (destination.existed && !sameFile) {
      throw invalid('Cannot move over an existing file.');
    }
    staged.set(source.display, { display: source.display, path: source.path, content: null, baseline, mode });
    staged.set(destination.display, {
      display: destination.display,
      path: destination.path,
      content: updated,
      baseline: sameFile ? baseline : { data: null, mode: null, digest: null },
      mode,
    });
    affected.push({ path: destination.display, old_path: source.display, operation: 'move' });
    summaries.push(`R ${source.display} -> ${destination.display}`);
  }

  if (affected.length === 0) {
    throw invalid('No files were modified.');
  }
  const dryRun = args.dry_run ?? false;
  if (!dryRun) {
    await commitStaged([...staged.values()]);
    recordBaselines(scope.workspace.root, staged.values());
  }
  return {
    dry_run: dryRun,
    clean: true,
    base: workspace.display(scope.cwd),
    summary: summaries.join('\n'),
    affected_files: affected,
    additions,
    removals,
    warnings: [],
  };
}

async function capture(file: string, directoryMessage: string): Promise<Baseline> {
  const info = await stat(file);
  if (info.isDirectory()) {
    throw invalid(directoryMessage);
  }
  const data = await readFile(file);
  return { data, mode: info.mode & 0o777, digest: sha256(data) };
}

function decode(baseline: Baseline, display: string): string {
  if (baseline.data === null) return '';
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(baseline.data);
  } catch {
    throw new ToolFailure('UNSUPPORTED_ENCODING', `Patch target is not valid UTF-8: ${display}`, {
      category: 'validation',
    });
  }
}

/** Is the file still exactly what the patch was planned against? */
async function unchanged(change: StagedFile): Promise<boolean> {
  let info;
  try {
    info = await stat(change.path);
  } catch (error) {
    if (isMissing(error)) return change.baseline.data === null;
    throw error;
  }
  if (change.baseline.data === null || info.isDirectory()) return false;
  return (info.mode & 0o777) === change.baseline.mode && sha256(await readFile(change.path)) === change.baseline.digest;
}

async function assertUnchanged(change: StagedFile): Promise<void> {
  if (await unchanged(change)) return;
  throw new ToolFailure('PATCH_CONFLICT', `File changed while the patch was being prepared: ${change.display}`, {
    category: 'conflict',
    retryable: true,
    details: { path: change.display, retry_hint: 'Read the current file and regenerate the patch.' },
  });
}

/**
 * Write a set of files so that either all of them change or none do.
 *
 * A filesystem cannot replace several files in one step, so this does the
 * next best thing: every new file is fully written under a temporary name,
 * every original is moved aside as a backup, and only then are the new files
 * renamed into place. If any step fails, the backups are moved back.
 */
export async function commitStaged(changes: readonly StagedFile[]): Promise<void> {
  if (new Set(changes.map((change) => change.path)).size !== changes.length) {
    throw invalid('Patch staged the same path more than once.');
  }
  const createdDirectories: string[] = [];
  const prepared = new Map<string, string>();
  const backups = new Map<string, string>();
  const installed = new Set<string>();
  let keepBackups = false;
  try {
    for (const change of changes) {
      createdDirectories.push(...(await ensureDirectory(path.dirname(change.path))));
      if (change.content !== null) {
        prepared.set(change.path, await writeTemporary(change));
      }
    }
    for (const change of changes) {
      await assertUnchanged(change);
    }
    for (const change of changes) {
      // Checked again right before the original moves: the window for a concurrent edit is now one rename wide.
      await assertUnchanged(change);
      if (change.baseline.data !== null) {
        const backup = path.join(path.dirname(change.path), BACKUP_PREFIX + randomBytes(6).toString('hex'));
        await rename(change.path, backup);
        backups.set(change.path, backup);
        await syncDirectory(path.dirname(change.path));
      }
    }
    for (const change of changes) {
      const temporary = prepared.get(change.path);
      if (temporary === undefined) continue;
      // A new file has no backup to restore, so never overwrite one that appeared in the meantime.
      if (!backups.has(change.path)) await assertUnchanged(change);
      await rename(temporary, change.path);
      installed.add(change.path);
      await syncDirectory(path.dirname(change.path));
    }
  } catch (error) {
    const rollbackErrors = await rollback(changes, backups, installed, createdDirectories);
    if (rollbackErrors.length > 0) {
      keepBackups = true;
      const displays = new Map(changes.map((change) => [change.path, change.display]));
      throw new ToolFailure(
        'PATCH_ROLLBACK_FAILED',
        'Patch failed and one or more files could not be restored; recovery backups were preserved.',
        {
          category: 'internal',
          details: {
            rollback_errors: rollbackErrors,
            recovery_backups: Object.fromEntries([...backups].map(([target, backup]) => [displays.get(target) ?? target, backup])),
            cause: error instanceof Error ? error.message : String(error),
          },
        },
      );
    }
    if (error instanceof ToolFailure) throw error;
    // Typically a file held open by an editor or a scanner. Everything was restored, so retrying is safe.
    throw new ToolFailure('PATCH_WRITE_FAILED', `Could not write the patch; no files were changed. ${(error as Error).message}`, {
      category: 'runtime',
      retryable: true,
    });
  } finally {
    for (const temporary of prepared.values()) {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
    if (!keepBackups) {
      for (const backup of backups.values()) {
        // A leftover hidden backup is harmless; failing the patch over it would not be.
        await rm(backup, { force: true }).catch(() => undefined);
      }
    }
  }
}

async function rollback(
  changes: readonly StagedFile[],
  backups: Map<string, string>,
  installed: Set<string>,
  createdDirectories: readonly string[],
): Promise<string[]> {
  const errors: string[] = [];
  for (const change of [...changes].reverse()) {
    try {
      if (installed.has(change.path)) {
        await rm(change.path, { force: true });
      }
      const backup = backups.get(change.path);
      if (backup !== undefined) {
        await rename(backup, change.path);
        backups.delete(change.path);
      }
    } catch (error) {
      errors.push(`${change.display}: ${(error as Error).message}`);
    }
  }
  for (const directory of [...createdDirectories].reverse()) {
    await rmdir(directory).catch(() => undefined);
  }
  return errors;
}

/** Flush a directory so a rename inside it survives a power loss. Not possible on Windows, where it is skipped. */
async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r').catch(() => null);
  if (handle === null) return;
  await handle.sync().catch(() => undefined);
  await handle.close().catch(() => undefined);
}

/** Create `directory` and any missing parents; return the ones that were created, outermost first. */
async function ensureDirectory(directory: string): Promise<string[]> {
  const missing: string[] = [];
  let current = directory;
  while (!(await stat(current).then(() => true, () => false))) {
    missing.unshift(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  await mkdir(directory, { recursive: true });
  return missing;
}

/** Write the new content next to its destination and flush it, so the final rename swaps in a complete file. */
async function writeTemporary(change: StagedFile): Promise<string> {
  const temporary = path.join(path.dirname(change.path), TEMP_PREFIX + randomBytes(6).toString('hex'));
  const handle = await open(temporary, 'wx');
  try {
    await handle.writeFile(change.content ?? '', 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  await chmod(temporary, change.mode ?? 0o644);
  return temporary;
}
