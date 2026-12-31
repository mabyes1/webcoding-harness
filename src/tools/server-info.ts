import { describeAdmin } from '../core/admin-hint.ts';
import { openOwnerView, type AdminSummary } from '../core/core.ts';
import { ToolFailure } from '../core/errors.ts';
import { SERVER_NAME, SERVER_VERSION } from '../version.ts';
import { defineTool } from './tool.ts';

interface ServerInfo {
  server: string;
  version: string;
  /** What this computer is called. */
  computer?: string;
  protocol_era: 'legacy' | 'modern';
  authenticated: boolean;
  started_at: string;
  uptime_seconds: number;
  workspace?: string;
  workspace_name?: string;
  default_cwd?: string;
  default_cwd_scope?: string;
  /** Set instead of the workspace fields when the caller's workspace cannot be opened. */
  workspace_error?: { code: string; message: string };
  /** Every workspace this server allows; set_default_cwd(workspace=...) switches between them. */
  workspace_allowlist: { name: string; path: string }[];
  permission_mode: string;
  /** The current workspace's AGENTS.md / CLAUDE.md files: the root ones, then nested ones to read before working there. */
  project_context?: { root_files: string[]; nested_files: string[]; warnings: string[] };
  tools: readonly string[];
  /** Admin YOLO here (Windows, once installed): whether it is open. */
  admin_yolo?: AdminSummary;
}

export const serverInfoTool = defineTool({
  name: 'server_info',
  title: 'Server info',
  description: 'Use first for MCP/infrastructure diagnosis and server capabilities.',
  input: {},
  readOnly: true,
  idempotent: true,
  async run(_args, context): Promise<ServerInfo> {
    const info: ServerInfo = {
      server: SERVER_NAME,
      version: SERVER_VERSION,
      ...(context.core.computer ? { computer: context.core.computer } : {}),
      protocol_era: context.era,
      authenticated: context.owner !== null,
      started_at: context.startedAt.toISOString(),
      uptime_seconds: Math.round((Date.now() - context.startedAt.getTime()) / 1000),
      workspace_allowlist: context.core.catalog.entries.map(({ name, path }) => ({ name, path })),
      permission_mode: context.core.mode,
      ...(context.core.admin?.cachedState()?.installed ? { admin_yolo: context.core.admin.cachedState()! } : {}),
      tools: context.toolNames ?? [],
    };
    try {
      const view = await openOwnerView(context.core, context.owner);
      info.workspace = view.workspace.root;
      info.workspace_name = view.workspaceName;
      info.default_cwd = view.workspace.display(view.cwd);
      info.default_cwd_scope = view.scope === 'owner' ? 'oauth_owner_workspace' : 'server';
      const entry = context.core.catalog.find(view.workspaceName);
      if (entry) {
        const project = await context.core.projects.get(entry.path);
        info.project_context = {
          root_files: project.rootFiles.map((file) => file.path),
          nested_files: project.nestedFiles,
          warnings: project.warnings,
        };
      }
    } catch (error) {
      // This is the tool a model calls when something is wrong, so it reports the problem instead of failing.
      if (!(error instanceof ToolFailure)) throw error;
      info.workspace_error = { code: error.code, message: error.message };
    }
    return info;
  },
  render(info) {
    const lines = [`${info.server} ${info.version}${info.computer ? ` on ${info.computer}` : ''}`];
    if (info.workspace_error) {
      lines.push(`Workspace problem: ${info.workspace_error.code}: ${info.workspace_error.message}`);
    } else {
      lines.push(`Workspace: ${info.workspace}`);
      lines.push(`Relative paths use: ${info.default_cwd} (within workspace; scope: ${info.default_cwd_scope}).`);
    }
    if (info.workspace_allowlist.length > 1) {
      lines.push(`Allowed workspaces: ${info.workspace_allowlist.map((entry) => `${entry.name} (${entry.path})`).join(', ')}`);
    }
    lines.push(`Mode: ${info.permission_mode}.`);
    const admin = describeAdmin(info.admin_yolo);
    if (admin) lines.push(admin);
    const project = info.project_context;
    if (project && (project.root_files.length || project.nested_files.length)) {
      const files = [...project.root_files, ...project.nested_files];
      lines.push(`Project instructions (read with read_file before changing files under their folders): ${files.join(', ')}`);
    }
    return lines.join('\n');
  },
});
