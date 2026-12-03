import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from './errors.ts';

interface OwnerRecord {
  /** Name of the workspace this owner last selected. */
  workspace?: string;
  /** Default cwd per workspace name, relative to that workspace's root. */
  cwd?: Record<string, string>;
}

interface StateFile {
  version: 1;
  owners: Record<string, OwnerRecord>;
}

/**
 * What the server remembers about each caller between requests: which
 * workspace they selected and their default cwd in it.
 *
 * The server keeps no protocol sessions, so this is keyed by who the caller
 * is. It is written to disk on every change, which is why a restart is
 * invisible to clients.
 */
export class OwnerStateStore {
  private readonly file: string | null;
  private readonly owners = new Map<string, OwnerRecord>();
  private writes: Promise<void> = Promise.resolve();

  private constructor(file: string | null) {
    this.file = file;
  }

  /** Pass `null` to keep the state in memory only. */
  static async open(file: string | null): Promise<OwnerStateStore> {
    const store = new OwnerStateStore(file);
    if (file === null) {
      return store;
    }
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return store;
      throw error;
    }
    try {
      const parsed = JSON.parse(text) as Partial<StateFile>;
      for (const [owner, record] of Object.entries(parsed.owners ?? {})) {
        store.owners.set(owner, record);
      }
    } catch {
      // Losing remembered directories is recoverable; refusing to start is not.
      console.error(`Ignoring unreadable state file ${file}; callers start from the workspace root.`);
    }
    return store;
  }

  selectedWorkspace(owner: string | null): string | undefined {
    return this.owners.get(key(owner))?.workspace;
  }

  /** The stored default cwd for `workspace`, or `.` when none was set. */
  cwd(owner: string | null, workspace: string): string {
    return this.owners.get(key(owner))?.cwd?.[workspace] ?? '.';
  }

  async selectWorkspace(owner: string | null, workspace: string): Promise<void> {
    this.record(owner).workspace = workspace;
    await this.persist();
  }

  async setCwd(owner: string | null, workspace: string, cwd: string): Promise<void> {
    const record = this.record(owner);
    record.workspace = workspace;
    record.cwd = { ...record.cwd, [workspace]: cwd };
    await this.persist();
  }

  private record(owner: string | null): OwnerRecord {
    const existing = this.owners.get(key(owner));
    if (existing) return existing;
    const created: OwnerRecord = {};
    this.owners.set(key(owner), created);
    return created;
  }

  /** Writes are queued so two changes can never interleave on disk. A failed write keeps the state in memory. */
  private persist(): Promise<void> {
    const file = this.file;
    if (file === null) {
      return Promise.resolve();
    }
    this.writes = this.writes
      .then(() => writeAtomically(file, { version: 1, owners: Object.fromEntries(this.owners) }))
      .catch((error: unknown) => {
        console.error(`Could not save ${file}; remembered directories will not survive a restart:`, error);
      });
    return this.writes;
  }
}

/** Callers without an identity (no authentication configured, or stdio) share one record. */
function key(owner: string | null): string {
  return owner === null ? 'local' : `owner:${owner}`;
}

async function writeAtomically(file: string, state: StateFile): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(state, null, 1)}\n`, 'utf8');
    // On Windows a reader holding the old file can make the rename fail for a moment.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temporary, file);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= 20 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
