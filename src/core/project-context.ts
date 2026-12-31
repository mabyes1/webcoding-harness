import { open, readdir } from 'node:fs/promises';
import path from 'node:path';

/** Files in which a project tells coding assistants how to work in it. */
const CONTEXT_FILE_NAMES = new Set(['agents.md', 'claude.md']);
const SKIPPED_DIRS = new Set([
  '.git', '.hg', '.svn', '.reference', 'node_modules', 'target', 'dist', 'build', '.venv', 'venv', '.tox',
  '.mypy_cache', '.pytest_cache', '.ruff_cache', '__pycache__', '.next', '.cache', 'bin', 'obj',
]);
const MAX_ROOT_BYTES = 32 * 1024;
const MAX_FILE_BYTES = 16 * 1024;
const MAX_NESTED_FILES = 64;
const MAX_SCAN_DIRS = 5000;
const MAX_SCAN_DEPTH = 8;
const CACHE_MS = 5 * 60 * 1000;

export interface ProjectContext {
  /** The workspace root's own instruction files, with their text (cut at a size limit). */
  rootFiles: { path: string; content: string; truncated: boolean }[];
  /** Instruction files further down, as workspace-relative paths, nearest first. */
  nestedFiles: string[];
  warnings: string[];
}

/**
 * The instruction files of a workspace. The root's are read in full (up to a
 * limit); the nested ones are only listed, shallowest first, for the model to
 * read before working in their folders. The search is bounded, because a
 * workspace can be an umbrella of many projects.
 */
export async function loadProjectContext(root: string): Promise<ProjectContext> {
  const context: ProjectContext = { rootFiles: [], nestedFiles: [], warnings: [] };
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    context.warnings.push(`Could not read the workspace root: ${(error as Error).message}`);
    return context;
  }
  let remaining = MAX_ROOT_BYTES;
  for (const entry of entries.filter((item) => item.isFile() && CONTEXT_FILE_NAMES.has(item.name.toLowerCase())).sort(byName)) {
    if (remaining <= 0) {
      context.warnings.push('Root instruction byte limit reached.');
      break;
    }
    const budget = Math.min(MAX_FILE_BYTES, remaining);
    const read = await readPrefix(path.join(root, entry.name), budget).catch(() => null);
    if (!read) {
      context.warnings.push(`Could not read ${entry.name}.`);
      continue;
    }
    context.rootFiles.push({ path: entry.name, content: read.text, truncated: read.truncated });
    remaining -= Buffer.byteLength(read.text, 'utf8');
  }

  // Breadth first, so the projects right under an umbrella workspace are found before deep folders.
  let level = entries
    .filter((item) => item.isDirectory() && !item.name.startsWith('.') && !SKIPPED_DIRS.has(item.name.toLowerCase()))
    .map((item) => item.name)
    .sort();
  let scanned = 0;
  for (let depth = 1; level.length && depth <= MAX_SCAN_DEPTH; depth++) {
    const next: string[] = [];
    for (const relative of level) {
      if (scanned >= MAX_SCAN_DIRS || context.nestedFiles.length >= MAX_NESTED_FILES) break;
      scanned += 1;
      let children: import('node:fs').Dirent[];
      try {
        children = await readdir(path.join(root, relative), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children.sort(byName)) {
        const childPath = `${relative}/${child.name}`;
        if (child.isFile() && CONTEXT_FILE_NAMES.has(child.name.toLowerCase())) {
          if (context.nestedFiles.length < MAX_NESTED_FILES) context.nestedFiles.push(childPath);
        } else if (child.isDirectory() && !child.name.startsWith('.') && !SKIPPED_DIRS.has(child.name.toLowerCase())) {
          next.push(childPath);
        }
      }
    }
    if (scanned >= MAX_SCAN_DIRS) {
      context.warnings.push(`Stopped looking for nested instruction files after ${MAX_SCAN_DIRS} folders.`);
      break;
    }
    if (context.nestedFiles.length >= MAX_NESTED_FILES) {
      context.warnings.push(`Nested instruction list truncated to ${MAX_NESTED_FILES} files.`);
      break;
    }
    level = next;
  }
  return context;
}

function byName(left: { name: string }, right: { name: string }): number {
  return left.name.localeCompare(right.name);
}

async function readPrefix(file: string, budget: number): Promise<{ text: string; truncated: boolean }> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(budget + 1);
    const { bytesRead } = await handle.read(buffer, 0, budget + 1, 0);
    const truncated = bytesRead > budget;
    // A cut in the middle of a character leaves one replacement character at the end; drop it.
    const text = buffer.subarray(0, Math.min(bytesRead, budget)).toString('utf8').replace(/�$/, '').replace(/^﻿/, '');
    return { text, truncated };
  } finally {
    await handle.close();
  }
}

/**
 * Keeps each workspace's context for a few minutes and refreshes it in the
 * background, so building the server instructions never waits on a disk walk.
 */
export class ProjectContextCache {
  readonly #entries = new Map<string, { context: ProjectContext | null; loadedAt: number; loading: Promise<void> | null }>();

  /** The context if known (possibly a few minutes old), else null; either way a refresh starts when due. */
  peek(root: string): ProjectContext | null {
    let entry = this.#entries.get(root);
    if (!entry) {
      entry = { context: null, loadedAt: 0, loading: null };
      this.#entries.set(root, entry);
    }
    if (!entry.loading && Date.now() - entry.loadedAt > CACHE_MS) {
      const current = entry;
      current.loading = loadProjectContext(root)
        .then((context) => {
          current.context = context;
          current.loadedAt = Date.now();
        })
        .catch(() => undefined)
        .finally(() => (current.loading = null));
    }
    return entry.context;
  }

  async get(root: string): Promise<ProjectContext> {
    const known = this.peek(root);
    if (known) return known;
    await this.#entries.get(root)?.loading;
    return this.#entries.get(root)?.context ?? { rootFiles: [], nestedFiles: [], warnings: [] };
  }
}

/** What every client is told when it connects: how to use these tools, then the project's own instructions. */
export function serverInstructions(context: ProjectContext | null, options: { computer?: string | null; adminYolo?: boolean; desktop?: boolean } = {}): string {
  const sections = [
    ...(options.computer
      ? [
          `These tools act on the user's computer named "${options.computer}". The user may have connected other computers through similar tools: use these only for work on "${options.computer}", and ask when it is unclear which computer is meant.`,
        ]
      : []),
    'Use these tools for coding work inside the configured workspaces. Tool calls and their results are not shown to the user; say in your reply what you did.',
    'Use apply_patch to change files; do not create or edit files through exec_command.',
    'Relative paths, including apply_patch paths, use the persistent default cwd. Call set_default_cwd with project_name (a first-level folder of the workspace) before project work, or with workspace to switch to another allowed workspace.',
    'When a tool returns PERMISSION_REQUIRED, call request_permissions with the same tool name and arguments. The signed-in user is asked to approve; retry the original call unchanged only after approval.',
    'When the user can do a small step faster or more safely than the tools (a click in an app, plugging in a device, a decision), use human_help_me.',
  ];
  if (options.desktop) {
    sections.push('For a step in a Windows app, try desktop_use first; it works in the background. Ask with human_help_me when the app cannot be operated that way.');
  }
  if (options.adminYolo) {
    sections.push(
      'This computer has Admin YOLO. When a command needs administrator rights (access denied, requires elevation), do not just hand it back to the user: call admin_mode with action "open" and a clear reason. The user approves it on their computer, and the call waits for them; do not ask for codes in the chat. Then run the command with exec_admin_command. It stays open at most 30 minutes.',
    );
  }
  for (const file of context?.rootFiles ?? []) {
    sections.push(`Project instructions from ${file.path}${file.truncated ? ' [truncated]' : ''}:\n${file.content}`);
  }
  if (context?.nestedFiles.length) {
    sections.push(
      'Nested project instruction files are listed below. Before changing files under one of their folders, read the applicable file with read_file:\n' +
        context.nestedFiles.map((file) => `- ${file}`).join('\n'),
    );
  }
  return sections.join('\n\n');
}
