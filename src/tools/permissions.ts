import { access } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { describeAdmin } from '../core/admin-hint.ts';
import { openOwnerView, type AdminSummary } from '../core/core.ts';
import { ToolFailure } from '../core/errors.ts';
import { MAX_ACTIVE_SESSIONS } from '../core/exec/registry.ts';
import { shellCommand } from '../core/exec/shell.ts';
import { commandSubject, execSubject } from '../core/permissions.ts';
import { defineTool } from './tool.ts';

/** Kept as a list for clients that already send these names. Only `destructive_command` gates anything today. */
const PERMISSION_NAMES = [
  'network',
  'destructive_command',
  'interactive_session',
  'long_timeout',
  'sensitive_env',
  'shell_expansion',
  'inline_script',
  'privileged_executable',
  'filesystem_escape',
  'write_generated_or_ignored',
] as const;

type PermissionResult = {
  status: 'granted';
  grant_id: string;
  expires_at: string | null;
  constraints: Record<string, unknown>;
  warnings: string[];
};

export const requestPermissionsTool = defineTool({
  name: 'request_permissions',
  title: 'Request permissions',
  description:
    'After PERMISSION_REQUIRED, ask the signed-in user for approval. If granted, retry the same arguments; once/session grants are owner-scoped and expire.',
  input: {
    tool_name: z.enum(['exec_command', 'apply_patch']),
    permission: z.enum(PERMISSION_NAMES),
    reason: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()),
    scope: z.enum(['once', 'session']).default('once'),
    ttl_seconds: z.int().min(1).max(3600).default(300),
    approval_timeout_seconds: z.int().min(5).max(85).default(75),
  },
  async run(args, context): Promise<PermissionResult> {
    const view = await openOwnerView(context.core, context.owner);
    if (context.core.mode === 'yolo') {
      return {
        status: 'granted',
        grant_id: 'yolo-mode',
        expires_at: null,
        constraints: { mode: 'yolo', workspace: view.workspace.root },
        warnings: ['The server runs in yolo mode: nothing needs approval, so no grant was created.'],
      };
    }
    // What the user is shown, and what a `once` grant is tied to, is the operation itself:
    // for a command, the command and the folder it runs in.
    let subject: string;
    if (args.tool_name === 'exec_command' && typeof args.arguments.cmd === 'string') {
      const raw = args.arguments.workdir ?? args.arguments.cwd ?? '.';
      const folder = await view.resolveExisting(typeof raw === 'string' ? raw : '.');
      subject = commandSubject(args.arguments.cmd) === '' ? '' : execSubject(args.arguments.cmd, folder.path);
    } else {
      subject = JSON.stringify(args.arguments);
    }
    if (subject === '' || subject === '{}') {
      throw new ToolFailure('INVALID_ARGUMENT', 'arguments must be the arguments of the call that was refused.', {
        category: 'validation',
      });
    }
    if (context.core.approval === null) {
      throw new ToolFailure(
        'APPROVAL_UNAVAILABLE',
        'This server has no way to ask the user for approval.',
        {
          category: 'runtime',
          details: {
            recovery: 'Tell the user what you wanted to run and why, and let them run it themselves.',
          },
        },
      );
    }
    const approved = await context.core.approval.request({
      toolName: args.tool_name,
      permission: args.permission,
      reason: args.reason,
      subject,
      scope: args.scope,
      ttlSeconds: args.ttl_seconds,
      timeoutSeconds: args.approval_timeout_seconds,
      owner: context.owner,
    });
    if (!approved) {
      throw new ToolFailure('PERMISSION_DENIED', 'The signed-in user did not approve the request.', {
        category: 'permission',
        details: {
          tool_name: args.tool_name,
          permission: args.permission,
          recovery: 'Do not retry unchanged. Continue without this operation, or explain to the user why it is needed.',
        },
      });
    }
    const grant = context.core.permissions.add(
      { owner: context.owner, workspace: view.workspaceName, toolName: args.tool_name, permission: args.permission, subject },
      args.scope,
      args.ttl_seconds,
    );
    return {
      status: 'granted',
      grant_id: grant.id,
      expires_at: grant.expiresAt.toISOString(),
      constraints: {
        tool_name: args.tool_name,
        permission: args.permission,
        scope: args.scope,
        workspace: view.workspace.root,
        same_arguments_required: args.scope === 'once',
        os_privileges: 'unchanged; this grant only relaxes a policy gate of this server',
      },
      warnings: args.scope === 'session' ? ['Session grant applies to this caller until expiry.'] : [],
    };
  },
  render(result) {
    if (result.grant_id === 'yolo-mode') {
      return 'No approval is needed in yolo mode. Retry the blocked tool.';
    }
    return `Permission granted (${String(result.constraints.scope)}) until ${result.expires_at}. Retry the blocked tool now with the same arguments.`;
  },
});

type Environment = {
  permission_mode: string;
  approval: { available: boolean; method: string | null };
  shell: { name: string };
  platform: string;
  sessions: { active: number; limit: number; available_slots: number };
  tools: { name: string; available: boolean; path: string | null }[];
  admin_yolo?: AdminSummary;
  warnings: string[];
};

/** Checked when the caller names none: the usual developer tools. */
const DEFAULT_TOOLS = ['rg', 'fd', 'git', 'node', 'dotnet', 'pwsh', 'powershell', 'python', 'adb'];

export const checkExecEnvironmentTool = defineTool({
  name: 'check_exec_environment',
  title: 'Check exec environment',
  description:
    'Use when command execution may fail: inspect sandbox/policy, available developer executables, and active execution-session pressure.',
  input: {
    tools: z.array(z.string().min(1)).max(64).optional(),
  },
  readOnly: true,
  idempotent: true,
  async run(args, context): Promise<Environment> {
    const { core } = context;
    const active = core.exec.activeCount;
    const names = [...new Set(args.tools?.length ? args.tools : DEFAULT_TOOLS)];
    const warnings: string[] = [];
    if (core.mode === 'trusted' && core.approval === null) {
      warnings.push('Irreversible commands cannot be approved on this server and will be refused.');
    }
    return {
      permission_mode: core.mode,
      approval: { available: core.approval !== null, method: core.approval?.method ?? null },
      shell: { name: (await shellCommand('')).name },
      platform: process.platform,
      sessions: { active, limit: MAX_ACTIVE_SESSIONS, available_slots: Math.max(0, MAX_ACTIVE_SESSIONS - active) },
      tools: await Promise.all(
        names.map(async (name) => {
          const found = await which(name);
          return { name, available: found !== null, path: found };
        }),
      ),
      ...(core.admin?.cachedState()?.installed ? { admin_yolo: core.admin.cachedState()! } : {}),
      warnings,
    };
  },
  render(result) {
    const approval =
      result.permission_mode === 'yolo'
        ? 'nothing needs approval'
        : result.approval.available
          ? `irreversible commands need approval (${result.approval.method})`
          : 'irreversible commands are refused: no approval method';
    return [
      `Mode: ${result.permission_mode}; ${approval}.`,
      `Shell: ${result.shell.name} on ${result.platform}.`,
      `Sessions: ${result.sessions.active} of ${result.sessions.limit} in use.`,
      `Tools: ${result.tools.map((tool) => `${tool.name}: ${tool.path ?? 'not found'}`).join('; ')}`,
      ...(describeAdmin(result.admin_yolo) ? [describeAdmin(result.admin_yolo)!] : []),
      ...result.warnings,
    ].join('\n');
  },
});

/** Where on PATH a program is, or null. On Windows the usual executable extensions are tried. A path is checked as given. */
async function which(name: string): Promise<string | null> {
  if (/[\\/]/.test(name)) {
    return path.isAbsolute(name) && (await access(name).then(() => true, () => false)) ? name : null;
  }
  const extensions = process.platform === 'win32' ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')] : [''];
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, name + extension);
      if (await access(candidate).then(() => true, () => false)) return candidate;
    }
  }
  return null;
}
