import path from 'node:path';
import { isMissing, ToolFailure } from './errors.ts';
import { Workspace } from './workspace.ts';

export interface WorkspaceEntry {
  /** What a client passes to select this workspace. */
  name: string;
  path: string;
}

const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}._-]{0,63}$/u;

/** A name for a directory nobody named: its own, with a dash for anything a name cannot have, such as spaces. */
function nameFor(location: string): string {
  const name = path
    .basename(location)
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-')
    .replace(/^[^\p{L}\p{N}]+|-+$/gu, '')
    .slice(0, 64);
  return NAME_PATTERN.test(name) ? name : 'workspace';
}

/** Parse `name=path`, or a bare path whose directory name becomes the name. */
export function parseWorkspaceEntry(text: string): WorkspaceEntry {
  const value = text.trim().replace(/^"|"$/g, '');
  const separator = value.indexOf('=');
  const named = separator > 0 && NAME_PATTERN.test(value.slice(0, separator).trim());
  const location = path.resolve(named ? value.slice(separator + 1).trim() : value);
  return { name: named ? value.slice(0, separator).trim() : nameFor(location), path: location };
}

/**
 * The fixed list of directory trees this server may open, set by whoever
 * started it. A client can choose among them but can never add one.
 */
export class WorkspaceCatalog {
  readonly entries: readonly WorkspaceEntry[];

  constructor(entries: readonly WorkspaceEntry[]) {
    if (entries.length === 0) {
      throw new Error('At least one workspace must be configured.');
    }
    const names = new Set<string>();
    for (const [index, entry] of entries.entries()) {
      if (!NAME_PATTERN.test(entry.name)) {
        throw new Error(`Workspace name is invalid: ${JSON.stringify(entry.name)} (${entry.path})`);
      }
      if (names.has(entry.name.toLowerCase())) {
        throw new Error(`Workspace name is used twice: ${entry.name}`);
      }
      if (entries.slice(0, index).some((other) => samePath(other.path, entry.path))) {
        throw new Error(`Workspace path is listed twice: ${entry.path}`);
      }
      names.add(entry.name.toLowerCase());
    }
    this.entries = entries.map((entry) => ({ name: entry.name, path: path.resolve(entry.path) }));
  }

  /** The workspace a caller gets before choosing one. */
  get initial(): WorkspaceEntry {
    return this.entries[0]!;
  }

  find(name: string): WorkspaceEntry | undefined {
    return this.entries.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
  }

  /** Look up a workspace by its name, or by the exact path it was configured with. */
  select(selector: string): WorkspaceEntry {
    const wanted = selector.trim();
    const entry =
      this.find(wanted) ?? this.entries.find((candidate) => wanted !== '' && samePath(candidate.path, wanted));
    if (!entry) {
      throw new ToolFailure('WORKSPACE_NOT_ALLOWED', 'Selected workspace is not in the configured allowlist.', {
        category: 'security',
        details: { selector, allowed: this.entries.map((candidate) => candidate.name) },
      });
    }
    return entry;
  }

  async open(entry: WorkspaceEntry): Promise<Workspace> {
    try {
      return await Workspace.open(entry.path);
    } catch (error) {
      // A configured root that is missing is usually an unplugged or offline drive, not a mistake by the caller.
      const missing = isMissing(error) || (error instanceof ToolFailure && error.message.includes('does not exist'));
      if (!missing) throw error;
      throw new ToolFailure(
        'WORKSPACE_UNAVAILABLE',
        `Workspace is unavailable: ${entry.name}. Reconnect its drive and retry.`,
        { category: 'runtime', retryable: true, details: { workspace: entry.name, path: entry.path } },
      );
    }
  }
}

function samePath(left: string, right: string): boolean {
  return path.relative(path.resolve(left), path.resolve(right)) === '';
}
