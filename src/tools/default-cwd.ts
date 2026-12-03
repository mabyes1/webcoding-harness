import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { openOwnerView, type OwnerView } from '../core/core.ts';
import { isMissing, ToolFailure } from '../core/errors.ts';
import { defineTool, type ToolContext } from './tool.ts';

interface CwdResult {
  /** Absolute path of the workspace root. */
  workspace: string;
  /** Workspace name, reported when the call switched workspaces. */
  name?: string;
  /** Relative to the workspace root; `.` is the root. */
  default_cwd: string;
  /** Who shares this setting: one authenticated caller, or everyone using this server. */
  scope: 'oauth_owner_workspace' | 'server';
}

const renderCwd = (result: CwdResult) => `Default working directory: ${result.default_cwd}`;

function cwdResult(view: OwnerView, cwd: string, name?: string): CwdResult {
  return {
    workspace: view.workspace.root,
    ...(name === undefined ? {} : { name }),
    default_cwd: view.workspace.display(cwd),
    scope: view.scope === 'owner' ? 'oauth_owner_workspace' : 'server',
  };
}

export const getDefaultCwdTool = defineTool({
  name: 'get_default_cwd',
  title: 'Get default cwd',
  description: 'Use to inspect the current default directory used by relative tool paths.',
  input: {},
  readOnly: true,
  idempotent: true,
  async run(_args, context) {
    const view = await openOwnerView(context.core, context.owner);
    return cwdResult(view, view.cwd);
  },
  render: renderCwd,
});

export const setDefaultCwdTool = defineTool({
  name: 'set_default_cwd',
  title: 'Set default cwd',
  description:
    'Enter a project or switch to a named allowlisted workspace with workspace. The selection persists across reconnects and relative paths.',
  input: {
    path: z.string().default('.'),
    project_name: z.string().min(1).max(255).optional(),
    workspace: z.string().min(1).max(64).optional(),
  },
  idempotent: true,
  async run(args, context) {
    const workspaceSelector = args.workspace?.trim() ?? '';
    const projectName = args.project_name?.trim() ?? '';
    const requestedPath = args.path.trim();

    if (workspaceSelector) {
      if (projectName || (requestedPath !== '' && requestedPath !== '.')) {
        throw new ToolFailure('INVALID_ARGUMENT', 'workspace cannot be combined with path or project_name.', {
          category: 'validation',
        });
      }
      return switchWorkspace(context, workspaceSelector);
    }

    const view = await openOwnerView(context.core, context.owner);
    const target = projectName
      ? await findProject(view.workspace.root, projectName)
      : await existingDirectory(view, args.path);
    await context.core.owners.setCwd(context.owner, view.workspaceName, view.workspace.display(target));
    return cwdResult(view, target);
  },
  render: renderCwd,
});

async function switchWorkspace(context: ToolContext, selector: string): Promise<CwdResult> {
  const entry = context.core.catalog.select(selector);
  // Open it before saving the choice, so an unplugged drive cannot become the caller's current workspace.
  await context.core.catalog.open(entry);
  await context.core.owners.selectWorkspace(context.owner, entry.name);
  const view = await openOwnerView(context.core, context.owner);
  return cwdResult(view, view.cwd, entry.name);
}

/** `path` is relative to the workspace root here, not to the current default cwd. */
async function existingDirectory(view: OwnerView, rawPath: string): Promise<string> {
  const resolved = await view.workspace.resolveExistingAt(view.workspace.root, rawPath);
  if (!(await stat(resolved.path)).isDirectory()) {
    throw new ToolFailure('NOT_A_DIRECTORY', 'Default cwd must be a directory.', { category: 'validation' });
  }
  return resolved.path;
}

/**
 * Pick a first-level directory of the workspace by name: an exact match, or
 * else a single case-insensitive match. An unknown or ambiguous name selects
 * the workspace root, so the model always lands somewhere it can list from.
 */
async function findProject(root: string, projectName: string): Promise<string> {
  if (projectName === '.' || projectName === '..' || /[\\/]/.test(projectName)) {
    throw new ToolFailure(
      'INVALID_PROJECT_NAME',
      'project_name must be a single first-level workspace directory name.',
      { category: 'validation' },
    );
  }
  const folded: string[] = [];
  try {
    for (const child of await readdir(root, { withFileTypes: true })) {
      const isDirectory =
        child.isDirectory() ||
        (child.isSymbolicLink() &&
          (await stat(path.join(root, child.name)).then(
            (info) => info.isDirectory(),
            () => false,
          )));
      if (!isDirectory) continue;
      if (child.name === projectName) return path.join(root, child.name);
      if (child.name.toLowerCase() === projectName.toLowerCase()) folded.push(child.name);
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
    return root;
  }
  return folded.length === 1 ? path.join(root, folded[0]!) : root;
}
