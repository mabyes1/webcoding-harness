import type { ChildProcess } from 'node:child_process';
import { truncateTextTail } from '../text.ts';

/** How much of each stream a session keeps. Older output is dropped from the front. */
export const SESSION_BUFFER_BYTES = 524_288;

export type OutputMode = 'delta' | 'tail' | 'none' | 'summary' | 'full';
export type StreamName = 'stdout' | 'stderr';

export interface Cursor {
  stdout: number;
  stderr: number;
}

/** One output stream of a command: a rolling window over everything it has written. */
export class OutputBuffer {
  /** The retained bytes. */
  data: Buffer = Buffer.alloc(0);
  /** Position in the whole stream where `data` starts. */
  startOffset = 0;
  /** Bytes the command has written in total, including dropped ones. */
  totalBytes = 0;
  droppedBytes = 0;
  private readonly limit: number;

  constructor(limit = SESSION_BUFFER_BYTES) {
    this.limit = limit;
  }

  append(chunk: Buffer): void {
    this.data = Buffer.concat([this.data, chunk]);
    this.totalBytes += chunk.length;
    const overflow = this.data.length - this.limit;
    if (overflow > 0) {
      this.data = this.data.subarray(overflow);
      this.startOffset = this.totalBytes - this.data.length;
      this.droppedBytes += overflow;
    }
  }

  /** The retained bytes from stream position `offset` onward. */
  since(offset: number): Buffer {
    return this.data.subarray(Math.max(0, offset - this.startOffset));
  }
}

export interface SnapshotOptions {
  /** Output after this position. When absent, the session's own remembered position is used and advanced. */
  afterCursor?: Cursor;
  outputMode?: OutputMode;
  tailLines?: number;
}

/** What a command looks like at one moment: its state and a bounded piece of its output. */
export interface SessionSnapshot {
  session_id: string;
  status: 'running' | 'exited' | 'timeout' | 'terminated' | 'killed' | 'terminating';
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  stdout_truncated_by: 'lines' | 'bytes' | null;
  stderr_truncated_by: 'lines' | 'bytes' | null;
  stdout_output_lines: number;
  stderr_output_lines: number;
  stdout_output_bytes: number;
  stderr_output_bytes: number;
  stdout_dropped_bytes: number;
  stderr_dropped_bytes: number;
  /** Bytes between the requested position and the oldest output still retained. */
  stdout_omitted_bytes: number;
  stderr_omitted_bytes: number;
  stdout_total_bytes: number;
  stderr_total_bytes: number;
  /** Pass this back as `after_cursor` to get only what comes next. */
  cursor: Cursor;
  output_mode: OutputMode;
  truncated: boolean;
  ok: true;
  warnings?: string[];
  [extra: string]: unknown;
}

/** A command started by `exec_command`, running or finished, with the output it has produced. */
export class ExecSession {
  readonly id: string;
  /** The caller that started it. Only they may read it or write to it. */
  owner: string | null = null;
  command = '';
  cwd = '';
  child: ChildProcess | null = null;
  startedAt = Date.now();
  completedAt: number | null = null;
  exitCode: number | null = null;
  signalName: string | null = null;
  timedOut = false;
  /** A stop was requested and the process has not gone away yet. */
  terminating = false;
  stdinClosed = false;
  warnings: string[] = [];
  readonly stdout: OutputBuffer;
  readonly stderr: OutputBuffer;
  /** Where the last cursor-less delta read stopped. */
  readonly lastRead: Cursor = { stdout: 0, stderr: 0 };

  constructor(id: string, bufferLimit = SESSION_BUFFER_BYTES) {
    this.id = id;
    this.stdout = new OutputBuffer(bufferLimit);
    this.stderr = new OutputBuffer(bufferLimit);
  }

  get running(): boolean {
    return this.completedAt === null;
  }

  get retainedBytes(): number {
    return this.stdout.data.length + this.stderr.data.length;
  }

  /** Everything still retained, both streams, labelled. Used for previews and summaries. */
  retainedOutput(): Buffer {
    const sections: Buffer[] = [];
    if (this.stdout.data.length > 0) {
      sections.push(Buffer.from('--- stdout ---\n'), this.stdout.data);
    }
    if (this.stderr.data.length > 0) {
      if (sections.length > 0) sections.push(Buffer.from('\n'));
      sections.push(Buffer.from('--- stderr ---\n'), this.stderr.data);
    }
    return Buffer.concat(sections);
  }

  hasOutputAfter(cursor: Cursor): boolean {
    return this.stdout.totalBytes > cursor.stdout || this.stderr.totalBytes > cursor.stderr;
  }

  snapshot(maxOutputBytes: number, options: SnapshotOptions = {}): SessionSnapshot {
    const outputMode = options.outputMode ?? 'delta';
    const tailLines = Math.max(1, Math.min(options.tailLines ?? 20, 1000));
    const after = options.afterCursor ?? { ...this.lastRead };
    const omitted = {
      stdout: Math.max(0, this.stdout.startOffset - after.stdout),
      stderr: Math.max(0, this.stderr.startOffset - after.stderr),
    };
    if (options.afterCursor === undefined && outputMode === 'delta') {
      this.lastRead.stdout = this.stdout.totalBytes;
      this.lastRead.stderr = this.stderr.totalBytes;
    }

    const select = (buffer: OutputBuffer, from: number): Buffer => {
      if (outputMode === 'none' || outputMode === 'summary') return Buffer.alloc(0);
      return outputMode === 'delta' ? buffer.since(from) : buffer.data;
    };
    // Every mode keeps the end of the output: the last `tailLines` lines within `maxOutputBytes`.
    const stdout = truncateTextTail(select(this.stdout, after.stdout).toString('utf8'), {
      maxLines: tailLines,
      maxBytes: maxOutputBytes,
    });
    const stderr = truncateTextTail(select(this.stderr, after.stderr).toString('utf8'), {
      maxLines: tailLines,
      maxBytes: maxOutputBytes,
    });

    let status: SessionSnapshot['status'];
    if (this.timedOut) status = 'timeout';
    else if (this.terminating && this.running) status = 'running';
    else if (this.signalName !== null) status = 'terminated';
    else status = this.running ? 'running' : 'exited';

    const snapshot: SessionSnapshot = {
      session_id: this.id,
      status,
      exit_code: this.exitCode,
      signal: this.signalName,
      timed_out: this.timedOut,
      stdout: stdout.content,
      stderr: stderr.content,
      stdout_truncated: stdout.truncated,
      stderr_truncated: stderr.truncated,
      stdout_truncated_by: stdout.truncatedBy,
      stderr_truncated_by: stderr.truncatedBy,
      stdout_output_lines: stdout.outputLines,
      stderr_output_lines: stderr.outputLines,
      stdout_output_bytes: stdout.outputBytes,
      stderr_output_bytes: stderr.outputBytes,
      stdout_dropped_bytes: this.stdout.droppedBytes,
      stderr_dropped_bytes: this.stderr.droppedBytes,
      stdout_omitted_bytes: omitted.stdout,
      stderr_omitted_bytes: omitted.stderr,
      stdout_total_bytes: this.stdout.totalBytes,
      stderr_total_bytes: this.stderr.totalBytes,
      cursor: { stdout: this.stdout.totalBytes, stderr: this.stderr.totalBytes },
      output_mode: outputMode,
      truncated:
        stdout.truncated || stderr.truncated || (outputMode === 'delta' && (omitted.stdout > 0 || omitted.stderr > 0)),
      ok: true,
    };
    const warnings = [...this.warnings];
    if (stdout.truncated) warnings.push(`stdout truncated from tail by ${stdout.truncatedBy}`);
    if (stderr.truncated) warnings.push(`stderr truncated from tail by ${stderr.truncatedBy}`);
    if (omitted.stdout > 0) warnings.push('stdout cursor skipped dropped bytes');
    if (omitted.stderr > 0) warnings.push('stderr cursor skipped dropped bytes');
    if (warnings.length > 0) snapshot.warnings = warnings;
    return snapshot;
  }
}
