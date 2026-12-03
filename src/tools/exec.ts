import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { openOwnerView, type OwnerView } from '../core/core.ts';
import { ToolFailure } from '../core/errors.ts';
import type { ExecResult } from '../core/exec/format.ts';
import { withAdminHint } from '../core/admin-hint.ts';
import { commandSubject, execSubject } from '../core/permissions.ts';
import { isIrreversibleCommand } from '../core/policy.ts';
import { defineTool, renderToolCall, type ToolContext } from './tool.ts';

const cursor = z.strictObject({
  stdout: z.int().min(0).default(0),
  stderr: z.int().min(0).default(0),
});

/** The arguments that choose how much output comes back. Shared by every tool that returns a session. */
const outputShape = {
  max_output_bytes: z.int().min(1).max(1048576).default(65536),
  output_mode: z.enum(['delta', 'tail', 'none', 'summary', 'full']).default('delta'),
  tail_lines: z.int().min(1).max(1000).default(20),
  after_cursor: cursor.optional(),
  verbosity: z.enum(['summary', 'preview', 'full']).optional(),
  preview_bytes: z.int().min(1).max(1048576).default(4096),
};

export const execCommandTool = defineTool({
  name: 'exec_command',
  title: 'Execute command',
  description:
    'Run commands as the signed-in desktop user. Long commands return a session_id; use write_stdin to send input or poll, kill_session to stop, and read_output for retained output. Irreversible operations need request_permissions approval in trusted mode. Set intent to a short user-facing run reason.',
  input: {
    cmd: z.string().min(1),
    intent: z
      .string()
      .min(1)
      .max(160)
      .describe('Short user-facing description of why this command is being run. Shown in the activity log.'),
    // Accepted for clients that still send it; commands always run as the user who started the server.
    execution_context: z.enum(['active_user']).default('active_user'),
    workdir: z.string().optional().meta({ default: '.' }),
    cwd: z.string().optional(),
    timeout_ms: z.int().min(1).max(600000).default(30000),
    yield_time_ms: z.int().min(0).max(30000).default(10000),
    stdin: z.string().max(262144).default(''),
    close_stdin: z
      .boolean()
      .default(false)
      .describe('Close stdin after initial input to send EOF. Otherwise keep it open for write_stdin.'),
    ...outputShape,
    env: z.record(z.string(), z.string()).default({}),
  },
  destructive: true,
  openWorld: true,
  errorStatus: 'failed',
  async run(args, context, call): Promise<ExecResult | DirectoryChange> {
    if (args.intent.trim() === '') {
      throw new ToolFailure('INVALID_ARGUMENT', 'arguments.intent must contain a user-facing description.', {
        category: 'validation',
      });
    }
    if (args.workdir !== undefined && args.cwd !== undefined && args.workdir !== args.cwd) {
      throw new ToolFailure('INVALID_ARGUMENT', 'workdir and cwd refer to different directories.', {
        category: 'validation',
      });
    }
    const view = await openOwnerView(context.core, context.owner);
    const workdir = await view.resolveExisting(args.workdir ?? args.cwd ?? '.');
    if (!(await stat(workdir.path)).isDirectory()) {
      throw new ToolFailure('NOT_A_DIRECTORY', 'workdir is not a directory.', { category: 'validation' });
    }
    const destination = await literalDirectoryChange(args.cmd, workdir.path, view);
    if (destination !== null) {
      return changeDirectory(destination, view, context);
    }
    requireApprovalIfIrreversible(args.cmd, workdir.path, view, context);
    const result = await context.core.exec.start({ ...args, cwd: workdir.path, owner: context.owner, signal: call.signal });
    return withAdminHint(result, context.core);
  },
  render: renderExec,
});

/**
 * In trusted mode a command that cannot be undone runs only after the user
 * approved it. Everything else, and everything in yolo mode, runs directly.
 */
function requireApprovalIfIrreversible(command: string, folder: string, view: OwnerView, context: ToolContext): void {
  if (context.core.mode === 'yolo' || !isIrreversibleCommand(command)) {
    return;
  }
  const approved = context.core.permissions.consume({
    owner: context.owner,
    workspace: view.workspaceName,
    toolName: 'exec_command',
    permission: 'destructive_command',
    subject: execSubject(command, folder),
  });
  if (approved) {
    return;
  }
  const canAsk = context.core.approval !== null;
  throw new ToolFailure('PERMISSION_REQUIRED', 'Irreversible commands require explicit permission. Nothing was executed.', {
    category: 'permission',
    retryable: canAsk,
    details: {
      permission: 'destructive_command',
      command: commandSubject(command),
      folder,
      recovery: canAsk
        ? 'Call request_permissions with tool_name="exec_command", permission="destructive_command", your reason, and these same arguments. The user is asked to approve; if they do, retry this call unchanged.'
        : 'This server has no way to ask the user for approval. Tell the user what you wanted to run and why, and let them run it themselves.',
    },
  });
}

type DirectoryChange = {
  status: 'exited';
  exit_code: 0;
  elapsed_ms: 0;
  stdout: '';
  stderr: '';
  cwd: string;
  default_cwd: string;
  cwd_persisted: true;
  summary: string;
};

/** `cd some/dir`, `Set-Location "x"` and the like, with one plain path and nothing else on the line. */
const DIRECTORY_CHANGE = /^\s*(?:cd|chdir|set-location|sl)\s+(?:(?:\/d|-literalpath|-path)\s+)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^;&|\r\n]+?))\s*$/i;

/**
 * A command that only changes directory would have no effect, because every
 * command starts in a fresh shell. Recognize it and return where it points, so
 * the caller's default cwd can be moved there instead.
 */
async function literalDirectoryChange(command: string, base: string, view: OwnerView): Promise<string | null> {
  const match = DIRECTORY_CHANGE.exec(command);
  const target = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
  // Variables, wildcards and `~` mean different things in different shells; leave those to the shell.
  if (target === '' || /[$%`*?~]/.test(target)) {
    return null;
  }
  try {
    const resolved = await realpath(path.resolve(base, target));
    return (await stat(resolved)).isDirectory() && view.workspace.contains(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

async function changeDirectory(destination: string, view: OwnerView, context: ToolContext): Promise<DirectoryChange> {
  const display = view.workspace.display(destination);
  await context.core.owners.setCwd(context.owner, view.workspaceName, display);
  return {
    status: 'exited',
    exit_code: 0,
    elapsed_ms: 0,
    stdout: '',
    stderr: '',
    cwd: destination,
    default_cwd: display,
    cwd_persisted: true,
    summary: `Default cwd changed to ${display} and will persist across connector reconnects.`,
  };
}

export const writeStdinTool = defineTool({
  name: 'write_stdin',
  title: 'Write stdin',
  description:
    'Send chars to an exec_command session, or empty chars to wait/poll. Set close_stdin=true to send EOF after input. Completed sessions can be polled but cannot accept input.',
  input: {
    session_id: z.string().min(1),
    chars: z.string().max(262144).default(''),
    close_stdin: z.boolean().default(false),
    yield_time_ms: z.int().min(0).max(30000).default(10000),
    ...outputShape,
  },
  run: async (args, context) => withAdminHint(await context.core.exec.writeStdin(args, context.owner), context.core),
  render: renderExec,
});

export const killSessionTool = defineTool({
  name: 'kill_session',
  title: 'Kill session',
  description:
    'Use to stop a known running exec_command session when it is no longer needed or is stuck; terminal one-shot commands do not need killing.',
  input: {
    session_id: z.string().min(1),
    signal: z.enum(['TERM', 'KILL', 'INT']).default('TERM'),
    wait_ms: z.int().min(0).max(30000).default(5000),
    ...outputShape,
  },
  destructive: true,
  run: (args, context) => context.core.exec.kill(args, context.owner),
  render: (result) => {
    const sent = typeof result.signal_sent === 'string' && result.signal_sent ? ` (signal ${result.signal_sent})` : '';
    return `Session ${String(result.session_id ?? '')}: ${String(result.status ?? 'completed')}${sent}.`;
  },
});

export const readOutputTool = defineTool({
  name: 'read_output',
  title: 'Read output',
  description:
    'Use only when exec/write/kill returned an output_ref and more retained stdout/stderr is needed; page by byte offset instead of rerunning the command.',
  input: {
    output_ref: z.string().min(1),
    stream: z.enum(['stdout', 'stderr']).optional(),
    offset: z.int().min(0).default(0),
    limit: z.int().min(1).max(1048576).default(4096),
  },
  readOnly: true,
  idempotent: true,
  run: async (args, context) => context.core.exec.readOutput(args, context.owner),
  render: renderReadOutput,
});

/**
 * The status line comes first, so the model never has to infer success from
 * the output: `Status: exited | exit code 0 | 412 ms`.
 */
export function renderExec(result: Record<string, unknown>): string {
  const header = [`Status: ${String(result.status ?? 'unknown')}`];
  if (result.exit_code !== null && result.exit_code !== undefined) header.push(`exit code ${String(result.exit_code)}`);
  if (result.signal) header.push(`signal ${String(result.signal)}`);
  if (result.timed_out) header.push('timed out');
  if (typeof result.elapsed_ms === 'number') header.push(`${Math.trunc(result.elapsed_ms)} ms`);
  const sections = [header.join(' | ')];
  if (typeof result.stdout === 'string' && result.stdout) sections.push(result.stdout);
  if (typeof result.stderr === 'string' && result.stderr) sections.push(`stderr:\n${result.stderr}`);
  if (sections.length === 1 && typeof result.preview === 'string' && result.preview) sections.push(result.preview);
  if (sections.length === 1 && typeof result.summary === 'string' && result.summary) sections.push(result.summary);
  if (result.status === 'running' && result.session_id) {
    sections.push(
      `Session still running; poll with write_stdin(session_id="${String(result.session_id)}", chars="", yield_time_ms=10000).`,
    );
  }
  if (typeof result.admin_hint === 'string') sections.push(`Hint: ${result.admin_hint}`);
  if (result.truncated) {
    const continuations = continuationLines(result);
    sections.push(
      ...(continuations.length > 0
        ? continuations
        : ['Output truncated; use read_output with the returned output_ref to read more.']),
    );
  }
  return sections.join('\n');
}

/** One line per cut stream, each with the call that reads the rest. */
function continuationLines(result: Record<string, unknown>): string[] {
  const refs = (typeof result.output_refs === 'object' && result.output_refs !== null ? result.output_refs : {}) as Record<string, unknown>;
  let streams = Array.isArray(result.truncated_output_streams)
    ? result.truncated_output_streams.filter((stream) => stream === 'stdout' || stream === 'stderr')
    : [];
  if (streams.length === 0) {
    streams = ['stdout', 'stderr'].filter(
      (stream) => result[`${stream}_truncated`] || Number(result[`${stream}_omitted_bytes`] ?? 0) > 0,
    );
  }
  if (streams.length === 0 && result.preview_truncated) {
    streams = ['stdout', 'stderr'].filter((stream) => refs[stream]);
  }
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const stream of streams) {
    const ref = refs[stream as string];
    if (typeof ref !== 'string' || ref === '' || seen.has(ref)) continue;
    seen.add(ref);
    lines.push(`${stream} output truncated; continue with ${renderToolCall('read_output', { output_ref: ref, offset: 0 })}.`);
  }
  if (lines.length === 0 && typeof result.output_ref === 'string' && result.output_ref) {
    lines.push(`Output truncated; continue with ${renderToolCall('read_output', { output_ref: result.output_ref, offset: 0 })}.`);
  }
  return lines;
}

export function renderReadOutput(result: Record<string, unknown>): string {
  if (typeof result.content !== 'string') return '';
  if (result.next_offset === null || result.next_offset === undefined) return result.content;
  const next = result.next_action as { tool: string; arguments: Record<string, unknown> } | undefined;
  const call = next
    ? renderToolCall(next.tool, next.arguments)
    : renderToolCall('read_output', { output_ref: result.stream_output_ref ?? result.output_ref ?? '', offset: result.next_offset });
  return `${result.content}\n[more: ${call}]`;
}
