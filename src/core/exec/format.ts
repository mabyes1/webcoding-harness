import { ToolFailure } from '../errors.ts';
import type { ExecSession, SessionSnapshot, StreamName } from './session.ts';

export const EXEC_PREVIEW_BYTES = 4096;

export type Verbosity = 'summary' | 'preview' | 'full';

export interface OutputArgs {
  verbosity?: Verbosity;
  preview_bytes?: number;
}

/** A result as it leaves the server. It starts as a snapshot and gains paging hints, or loses its output fields. */
export type ExecResult = Record<string, unknown> & { session_id: string; status: string; truncated: boolean };

export function outputRef(sessionId: string, stream: StreamName): string {
  return `session:${sessionId}:${stream}`;
}

/** The `read_output` call that fetches retained output a result did not include. */
export function readOutputAction(ref: string, offset = 0, limit = EXEC_PREVIEW_BYTES) {
  return { tool: 'read_output', arguments: { output_ref: ref, offset, limit } };
}

/** Keep the head and the tail of `data` within `limit` bytes, with a marker where the middle was cut. */
export function clipMiddle(data: Buffer, limit: number): [string, boolean] {
  const budget = Math.max(1, limit);
  if (data.length <= budget) {
    return [data.toString('utf8'), false];
  }
  const marker = Buffer.from('\n... output truncated ...\n');
  if (budget <= marker.length + 2) {
    return [data.subarray(0, budget).toString('utf8'), true];
  }
  const remaining = budget - marker.length;
  const head = Math.max(1, Math.floor(remaining / 2));
  const tail = Math.max(1, remaining - head);
  return [Buffer.concat([data.subarray(0, head), marker, data.subarray(data.length - tail)]).toString('utf8'), true];
}

/** One line that says how a command went: `exit 0 | 1.2s | 14 lines | tail: 'done'`. */
export function summarize(session: ExecSession, result: { elapsed_ms?: unknown; exit_code?: unknown; status?: unknown }): string {
  const lines = splitOutputLines(session.retainedOutput().toString('utf8'));
  let tail = '';
  for (let index = lines.length - 1; index >= 0 && tail === ''; index -= 1) {
    tail = lines[index]!.trim();
  }
  if (tail.length > 120) tail = `${tail.slice(0, 117)}...`;
  const elapsed = Number(result.elapsed_ms ?? 0) / 1000;
  const status = result.exit_code === null || result.exit_code === undefined ? String(result.status ?? 'running') : `exit ${String(result.exit_code)}`;
  const parts = [status, `${elapsed.toFixed(1)}s`, `${lines.length} lines`];
  if (tail) parts.push(`tail: ${quote(tail)}`);
  return parts.join(' | ');
}

function splitOutputLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** Quote the way the summary always has: single quotes, or double quotes when the text itself has a single quote. */
function quote(text: string): string {
  const escaped = text
    .replace(/\\/g, '\\\\')
    .replace(/\t/g, '\\t')
    // Any other control character would break the one-line summary.
    .replace(/[\u0000-\u001f\u007f]/g, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return text.includes("'") && !text.includes('"') ? `"${escaped}"` : `'${escaped.replace(/'/g, "\\'")}'`;
}

const OUTPUT_FIELDS = new Set([
  'stdout',
  'stderr',
  'stdout_truncated',
  'stderr_truncated',
  'stdout_truncated_by',
  'stderr_truncated_by',
  'stdout_output_lines',
  'stderr_output_lines',
  'stdout_output_bytes',
  'stderr_output_bytes',
  'stdout_omitted_bytes',
  'stderr_omitted_bytes',
]);

/**
 * Turn a snapshot into what the caller receives.
 *
 * It adds the exact follow-up call for whatever is still missing: a poll while
 * the command runs, or `read_output` for output that was cut. With a
 * `verbosity`, the output itself is replaced by a one-line summary, or by a
 * short preview, so a long build log does not fill the model's context.
 */
export function formatSessionOutput(session: ExecSession, snapshot: SessionSnapshot, args: OutputArgs): ExecResult {
  const result: ExecResult = { ...snapshot };
  const terminal = result.status !== 'running';
  if (!terminal) {
    result.next_action = {
      tool: 'write_stdin',
      arguments: {
        session_id: session.id,
        chars: '',
        yield_time_ms: 10000,
        output_mode: 'delta',
        after_cursor: snapshot.cursor,
      },
    };
  }

  const refs = { stdout: outputRef(session.id, 'stdout'), stderr: outputRef(session.id, 'stderr') };
  const truncatedStreams: StreamName[] = [];
  for (const stream of ['stdout', 'stderr'] as const) {
    if (snapshot[`${stream}_truncated`] || snapshot[`${stream}_omitted_bytes`] > 0) {
      truncatedStreams.push(stream);
    }
  }
  const mainStream: StreamName = truncatedStreams[0] ?? (!snapshot.stdout && snapshot.stderr ? 'stderr' : 'stdout');

  if (snapshot.truncated) {
    if (truncatedStreams.length === 0) truncatedStreams.push(mainStream);
    result.output_ref = refs[mainStream];
    result.output_stream = mainStream;
    result.output_refs = refs;
    result.output_truncated = true;
    result.truncated_output_streams = truncatedStreams;
    const actions = truncatedStreams.map((stream) => readOutputAction(refs[stream]));
    result.next_actions = actions;
    if (terminal) result.next_action = actions[0];
  }

  const verbosity = args.verbosity ?? (snapshot.output_mode === 'summary' ? 'summary' : undefined);
  if (verbosity === undefined) {
    return result;
  }
  if (!['summary', 'preview', 'full'].includes(verbosity)) {
    throw new ToolFailure('INVALID_ARGUMENT', 'verbosity must be one of: summary, preview, full.', {
      category: 'validation',
    });
  }
  result.summary = summarize(session, result);
  result.output_ref = refs[mainStream];
  result.output_stream = mainStream;
  result.output_refs = refs;
  if (verbosity === 'full') {
    return result;
  }

  const compact = Object.fromEntries(Object.entries(result).filter(([key]) => !OUTPUT_FIELDS.has(key))) as ExecResult;
  if (verbosity === 'preview') {
    const [preview, previewTruncated] = clipMiddle(session.retainedOutput(), args.preview_bytes ?? EXEC_PREVIEW_BYTES);
    compact.preview = preview;
    compact.preview_truncated = previewTruncated;
    compact.truncated = Boolean(compact.truncated) || previewTruncated;
    const listed = compact.truncated_output_streams as StreamName[] | undefined;
    if (previewTruncated && !listed?.length) {
      const streams = (['stdout', 'stderr'] as const).filter((stream) => session[stream].totalBytes > 0);
      compact.truncated_output_streams = streams;
      const actions = streams.map((stream) => readOutputAction(refs[stream]));
      compact.next_actions = actions;
      if (terminal && actions.length > 0) compact.next_action = actions[0];
    }
  }
  return compact;
}

interface Diagnostic {
  code: string;
  severity: 'error' | 'warning';
  evidence: string;
  suggested_fix?: string;
  suggested_next_command?: string;
}

/**
 * Label a finished command so a client can react without reading the output:
 * it timed out, its program was not found, or it exited with a failure.
 */
export function addDiagnostics(result: ExecResult, session: ExecSession): void {
  const shown = `${String(result.stderr ?? '')}\n${String(result.stdout ?? '')}`;
  // With output withheld (summary, preview), look at what the command actually printed.
  const output = shown.trim() === '' ? session.retainedOutput().toString('utf8') : shown;
  const lower = output.toLowerCase();
  const diagnostics: Diagnostic[] = [];
  const timedOut = result.timed_out === true || result.status === 'timeout';
  if (timedOut) {
    diagnostics.push({
      code: 'COMMAND_TIMED_OUT',
      severity: 'error',
      evidence: 'command timed out',
      suggested_fix: 'Increase timeout_ms only for trusted workloads, or run a narrower command.',
    });
  }
  if (result.truncated || result.stdout_truncated || result.stderr_truncated) {
    diagnostics.push({
      code: 'OUTPUT_TRUNCATED',
      severity: 'warning',
      evidence: 'stdout/stderr exceeded max_output_bytes or session buffer limits',
      suggested_fix: 'Increase max_output_bytes or poll the running session more frequently.',
    });
  }
  const notFound =
    result.exit_code === 127 ||
    lower.includes('command not found') ||
    lower.includes('is not recognized as the name of a cmdlet') ||
    lower.includes('commandnotfoundexception') ||
    (lower.includes("the term '") && lower.includes('is not recognized'));
  if (notFound) {
    diagnostics.push({
      code: 'EXECUTABLE_NOT_FOUND',
      severity: 'error',
      evidence: output.trim().slice(0, 240) || 'exit_code=127',
      suggested_fix: 'Check the program name and whether it is installed and on PATH.',
    });
  }
  if (diagnostics.length > 0) result.diagnostics = diagnostics;
  if (timedOut) {
    result.error_kind = 'timeout';
  } else if (result.exit_code !== null && result.exit_code !== undefined && result.exit_code !== 0) {
    result.error_kind = notFound ? 'tool_not_found' : 'process_exit';
    result.process_error = { kind: result.error_kind, exit_code: result.exit_code, signal: result.signal ?? null };
  }
}
