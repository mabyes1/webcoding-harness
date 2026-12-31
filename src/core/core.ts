import path from 'node:path';
import { ActivityLog } from './activity.ts';
import { BrowserHub } from './browser-hub.ts';
import { WorkspaceCatalog, type WorkspaceEntry } from './catalog.ts';
import { ToolFailure } from './errors.ts';
import { ExecRegistry } from './exec/registry.ts';
import { HelpDesk } from './human-help.ts';
import { ProjectContextCache } from './project-context.ts';
import { OwnerStateStore } from './owner-state.ts';
import { PermissionStore, type ApprovalProvider } from './permissions.ts';
import type { ResolvedPath, Workspace } from './workspace.ts';

/**
 * How much the model may do without asking.
 *
 * - `trusted`: sensitive operations need the user's approval.
 * - `yolo`: anything the user account can do runs without asking.
 */
export type PermissionMode = 'trusted' | 'yolo';

/** Everything that outlives a single request. Built once at startup and shared by every tool call. */
export interface Core {
  /** What the models are told this computer is called, or null to leave it out. */
  computer: string | null;
  catalog: WorkspaceCatalog;
  owners: OwnerStateStore;
  exec: ExecRegistry;
  mode: PermissionMode;
  permissions: PermissionStore;
  /** How to ask the human for approval, or null when this server has no way to. */
  approval: ApprovalProvider | null;
  /** Every tool call, for the person who owns the server. */
  activity: ActivityLog;
  /** Browsers connected through the extension, for browser jobs. */
  browsers: BrowserHub;
  /** Questions from the models to the human, answered on the status page. */
  help: HelpDesk;
  /** Each workspace's AGENTS.md / CLAUDE.md files, for the server instructions and server_info. */
  projects: ProjectContextCache;
  /** Admin YOLO as last known (Windows, once installed), so tools can point the model to it. Null where it does not exist. */
  admin: AdminStatusSource | null;
}

export interface AdminSummary {
  installed: boolean;
  open: boolean;
  expires_at: string | null;
  locked_until: string | null;
}

/** Anything that knows the Admin YOLO state without being asked (the Windows bridge). */
export interface AdminStatusSource {
  cachedState(): AdminSummary | null;
}

export interface CoreOptions {
  computer?: string | null;
  workspaces: readonly WorkspaceEntry[];
  /** Where per-caller state is saved, or `null` to keep it in memory. */
  stateFile: string | null;
  mode?: PermissionMode;
  approval?: ApprovalProvider | null;
  /** Where the activity history is kept, or `null` (the default) to keep it in memory only. */
  activityDir?: string | null;
  admin?: AdminStatusSource | null;
}

export async function createCore(options: CoreOptions): Promise<Core> {
  return {
    computer: options.computer ?? null,
    catalog: new WorkspaceCatalog(options.workspaces),
    owners: await OwnerStateStore.open(options.stateFile),
    exec: new ExecRegistry(),
    mode: options.mode ?? 'trusted',
    permissions: new PermissionStore(),
    approval: options.approval ?? null,
    activity: await ActivityLog.open(options.activityDir ?? null),
    browsers: new BrowserHub(),
    help: new HelpDesk(),
    projects: new ProjectContextCache(),
    admin: options.admin ?? null,
  };
}

/** Where one caller currently stands: their workspace and the directory their relative paths start from. */
export interface OwnerView {
  workspaceName: string;
  workspace: Workspace;
  /** Absolute default cwd. Stored state, so it may have been deleted since; path resolution re-checks it. */
  cwd: string;
  /** `owner` when the state belongs to an authenticated caller, `server` when every caller shares it. */
  scope: 'owner' | 'server';
  resolveExisting(rawPath?: string): Promise<ResolvedPath>;
  resolveForWrite(rawPath: string): Promise<ResolvedPath>;
}

export async function openOwnerView(core: Core, owner: string | null): Promise<OwnerView> {
  const selected = core.owners.selectedWorkspace(owner);
  const entry = selected === undefined ? core.catalog.initial : core.catalog.find(selected);
  if (!entry) {
    // Falling back to another workspace would point the caller's relative paths at a different project.
    throw new ToolFailure(
      'WORKSPACE_NOT_CONFIGURED',
      `The workspace selected earlier (${selected}) is no longer configured on this server. Nothing was executed.`,
      {
        category: 'runtime',
        retryable: true,
        details: {
          workspace: selected,
          allowed: core.catalog.entries.map((candidate) => candidate.name),
          recovery: 'Call set_default_cwd with workspace set to one of the allowed names, then retry.',
        },
      },
    );
  }
  const workspace = await core.catalog.open(entry);
  const stored = core.owners.cwd(owner, entry.name);
  const cwd = path.join(workspace.root, ...stored.split('/').filter((part) => part !== '.' && part !== ''));
  return {
    workspaceName: entry.name,
    workspace,
    cwd,
    scope: owner === null ? 'server' : 'owner',
    resolveExisting: (rawPath) => workspace.resolveExistingAt(cwd, rawPath),
    resolveForWrite: (rawPath) => workspace.resolveForWriteAt(cwd, rawPath),
  };
}
