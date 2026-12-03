import { spawn } from 'node:child_process';
import path from 'node:path';
import { findRepository } from './git.ts';

/**
 * Answers "does git ignore this path?" for paths anywhere in a workspace.
 *
 * A workspace is often a folder of several unrelated repositories, so each path
 * is checked against the repository that contains it. Git itself does the
 * matching, which keeps nested `.gitignore` files, negations and the user's
 * global excludes correct. Without git, or outside a repository, nothing is ignored.
 */
export class GitIgnore {
  private readonly root: string;
  private readonly repositories = new Map<string, string | null>();
  private gitMissing = false;
  /**
   * Repositories where git failed or ran out of time. They are not asked again:
   * a walk asks once per directory level, and a repository that stalls (a broken
   * worktree, a git setting that waits on an unreachable network path) would
   * otherwise cost the full wait at every level.
   */
  private readonly unanswered = new Set<string>();

  constructor(workspaceRoot: string) {
    this.root = workspaceRoot;
  }

  /** The subset of `paths` (absolute) that git ignores. */
  async ignored(paths: readonly string[]): Promise<Set<string>> {
    const byRepository = new Map<string, string[]>();
    for (const target of paths) {
      const repository = await this.repositoryFor(path.dirname(target));
      if (repository === null) continue;
      const group = byRepository.get(repository);
      if (group) group.push(target);
      else byRepository.set(repository, [target]);
    }
    const result = new Set<string>();
    await Promise.all(
      [...byRepository].map(async ([repository, members]) => {
        for (const target of await this.checkIgnore(repository, members)) {
          result.add(target);
        }
      }),
    );
    return result;
  }

  /**
   * Record a directory the caller has just listed, and whether the listing showed a `.git` entry.
   *
   * A walk that reports every directory this way, parents before children, never
   * makes this class look for `.git` on disk: a directory without one belongs to
   * whatever repository its parent belongs to. On a large tree that lookup was
   * most of the walk's time.
   */
  async enter(directory: string, holdsGitEntry: boolean): Promise<void> {
    if (this.repositories.has(directory)) return;
    if (holdsGitEntry) {
      this.repositories.set(directory, directory);
      return;
    }
    const parent = path.dirname(directory);
    this.repositories.set(directory, parent === directory ? null : await this.repositoryFor(parent));
  }

  /** Cached per directory: a walk asks about the same directories many times. */
  private async repositoryFor(directory: string): Promise<string | null> {
    const known = this.repositories.get(directory);
    if (known !== undefined) return known;
    const found = await findRepository(directory, this.root);
    this.repositories.set(directory, found);
    return found;
  }

  private async checkIgnore(repository: string, members: readonly string[]): Promise<string[]> {
    if (this.gitMissing || this.unanswered.has(repository)) return [];
    const relative = new Map(
      members.map((target) => [path.relative(repository, target).split(path.sep).join('/'), target] as const),
    );
    const output = await new Promise<string | null>((resolve) => {
      const child = spawn('git', ['-C', repository, 'check-ignore', '--stdin', '-z'], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        timeout: 10_000,
      });
      const chunks: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') this.gitMissing = true;
        resolve(null);
      });
      // 0 means some paths are ignored, 1 means none are; anything else is a failure.
      child.on('close', (code) => resolve(code === 0 || code === 1 ? Buffer.concat(chunks).toString('utf8') : null));
      child.stdin.on('error', () => undefined);
      child.stdin.end(`${[...relative.keys()].join('\0')}\0`);
    });
    if (output === null) {
      this.unanswered.add(repository);
      return [];
    }
    return output
      .split('\0')
      .map((entry) => relative.get(entry))
      .filter((target): target is string => target !== undefined);
  }
}
