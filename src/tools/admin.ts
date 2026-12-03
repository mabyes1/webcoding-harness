import { stat } from 'node:fs/promises';
import * as z from 'zod/v4';
import { openOwnerView } from '../core/core.ts';
import { ToolFailure } from '../core/errors.ts';
import type { AdminBridge, AdminExecResult, AdminState } from '../platform/windows-admin.ts';
import { defineTool, type Tool, type ToolContext } from './tool.ts';

function bridgeOf(admin: AdminBridge | null): AdminBridge {
  if (!admin) {
    throw new ToolFailure('ADMIN_NOT_SUPPORTED', 'Admin YOLO is available only on Windows.', { category: 'runtime' });
  }
  return admin;
}

function describe(state: AdminState): string {
  if (state.open && state.expires_at) {
    return `Admin YOLO is open until ${new Date(state.expires_at).toLocaleTimeString('en-GB')} (${state.expires_at}); exec_admin_command runs commands as administrator until then.`;
  }
  if (state.locked_until) {
    return `Admin YOLO is closed and locked after wrong codes until ${state.locked_until}.`;
  }
  return 'Admin YOLO is closed.';
}

type ModeResult = AdminState & { action: string };

/** How long the owner has to enter the code; typing in the box gives them the full time again. */
const APPROVAL_WAIT_MS = 120_000;

/**
 * Opens Admin YOLO with the owner's approval given on their own computer: a
 * window from the tray icon (and a card on the status page) shows the model's
 * reason, and the owner types the code from their authenticator app there. The
 * code goes from that window to the helper; the model never sees it, and no
 * chat service carries it (ChatGPT refuses tool calls that carry such a code).
 */
async function approveOnDesktop(
  bridge: AdminBridge,
  minutes: number,
  reason: string,
  context: ToolContext,
  signal: AbortSignal,
): Promise<AdminState> {
  const help = context.core.help;
  if (!help.reachable) {
    throw new ToolFailure('ADMIN_APPROVAL_UNAVAILABLE', 'There is no status page or tray window to approve this on.', {
      category: 'runtime',
      details: { recovery: 'Ask the user to open admin mode from the tray icon (Mode, Admin mode), then check admin_mode status.' },
    });
  }
  const answer = await help.ask(
    {
      caller: context.caller,
      kind: 'admin_code',
      minutes,
      reason: 'permission_blocked',
      request: reason,
      expected_result: '',
      return_to_agent: '',
      mode: 'blocking',
    },
    APPROVAL_WAIT_MS,
    signal,
  );
  if (answer.outcome === 'done') return bridge.status();
  if (answer.answer === 'ADMIN_LOCKED') {
    throw new ToolFailure('ADMIN_LOCKED', 'Too many wrong codes were entered; Admin YOLO is locked for now.', { category: 'permission' });
  }
  throw new ToolFailure(
    'ADMIN_NOT_APPROVED',
    answer.outcome === 'skip' ? 'The user declined to open Admin YOLO.' : 'Nobody approved Admin YOLO on the computer within 2 minutes.',
    {
      category: 'permission',
      details: {
        recovery:
          'Do not ask again right away. Tell the user what you need administrator rights for; they can approve when they are at the computer, or run the command themselves.',
      },
    },
  );
}

export function adminTools(admin: AdminBridge | null): Tool[] {
  const adminModeTool = defineTool({
    name: 'admin_mode',
    title: 'Admin mode',
    description:
      'Admin YOLO lets exec_admin_command run commands as administrator for at most 30 minutes. status shows it. open asks the user to approve it on their computer: a window (and the status page) shows your reason, and the user confirms there; the call waits up to 2 minutes. Give a clear reason. close ends it early.',
    input: {
      action: z.enum(['status', 'open', 'close']),
      /** Only when the user typed the code to you themselves; normally they enter it on their computer. */
      code: z.string().regex(/^\d{6}$/).optional(),
      minutes: z.int().min(1).max(30).default(30),
      reason: z.string().max(500).optional(),
    },
    secretArgs: ['code'],
    async run(args, context, call): Promise<ModeResult> {
      const bridge = bridgeOf(admin);
      if (args.action === 'open') {
        if (args.code) return { action: 'open', ...(await bridge.open(args.code, args.minutes, args.reason ?? '')) };
        return { action: 'open', ...(await approveOnDesktop(bridge, args.minutes, args.reason ?? '', context, call.signal)) };
      }
      if (args.action === 'close') return { action: 'close', ...(await bridge.close()) };
      return { action: 'status', ...(await bridge.status()) };
    },
    render: (result) => describe(result),
  });

  const execAdminTool = defineTool({
    name: 'exec_admin_command',
    title: 'Exec admin command',
    description:
      'While Admin YOLO is open (see admin_mode), run one PowerShell command as administrator (the SYSTEM account) and wait for it to finish. Use exec_command for everything else; this is for what needs elevation, such as services, machine-wide settings or installs.',
    input: {
      cmd: z.string().min(1).max(100_000),
      intent: z.string().min(1).max(500).describe('A short reason shown to the user in the activity log.'),
      workdir: z.string().min(1).optional(),
      timeout_ms: z.int().min(1000).max(600_000).default(120_000),
    },
    destructive: true,
    openWorld: true,
    errorStatus: 'failed',
    async run(args, context): Promise<AdminExecResult & { state: AdminState }> {
      const bridge = bridgeOf(admin);
      const view = await openOwnerView(context.core, context.owner);
      const workdir = await view.resolveExisting(args.workdir ?? '.');
      if (!(await stat(workdir.path)).isDirectory()) {
        throw new ToolFailure('NOT_A_DIRECTORY', 'workdir is not a directory.', { category: 'validation' });
      }
      const { state, exec } = await bridge.exec(args.cmd, workdir.path, args.timeout_ms);
      return { ...exec, state };
    },
    render(result) {
      const head = [
        result.timed_out ? 'Status: timed out (stopped)' : `Status: exited | exit code ${result.exit_code}`,
        `${result.duration_ms} ms`,
        `as ${result.user}`,
      ].join(' | ');
      const parts = [head];
      if (result.stdout) parts.push(result.stdout.replace(/\n$/, ''));
      if (result.stderr) parts.push(`stderr:\n${result.stderr.replace(/\n$/, '')}`);
      parts.push(describe(result.state));
      return parts.join('\n');
    },
  });

  return [adminModeTool, execAdminTool];
}
