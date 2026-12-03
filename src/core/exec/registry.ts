import { randomBytes } from 'node:crypto';
import { ToolFailure } from '../errors.ts';
import { addDiagnostics, formatSessionOutput, outputRef, readOutputAction, EXEC_PREVIEW_BYTES, type ExecResult, type OutputArgs } from './format.ts';
import { ExecSession, SESSION_BUFFER_BYTES, type Cursor, type OutputMode, type StreamName } from './session.ts';
import { shellCommand, spawnShell, stopTree, type StopSignal } from './shell.ts';

export const MAX_ACTIVE_SESSIONS = 16;
const MAX_RETAINED_SESSIONS = 32;
const MAX_RETAINED_BYTES = 16 * 1024 * 1024;
const RETAINED_TTL_MS = 300_000;
const POLL_MS = 20;

export interface SnapshotArgs extends OutputArgs {
  output_mode?: OutputMode;
  tail_lines?: number;
  after_cursor?: Partial<Cursor>;
  max_output_bytes?: number;
}

export interface StartArgs extends SnapshotArgs {
  cmd: string;
  /** Absolute directory to run in. */
  cwd: string;
  owner: string | null;
  env?: Record<string, string>;
  /** The command is stopped when it has run this long. */
  timeout_ms?: number;
  /** How long to wait for it to finish before answering with `running`. */
  yield_time_ms?: number;
  stdin?: string;
  close_stdin?: boolean;
  /** Aborted when the client cancels the call that starts the command. */
  signal?: AbortSignal;
}

export interface WriteArgs extends SnapshotArgs {
  session_id: string;
  chars?: string;
  close_stdin?: boolean;
  yield_time_ms?: number;
}

export interface KillArgs extends SnapshotArgs {
  session_id: string;
  signal?: StopSignal;
  wait_ms?: number;
}

export interface ReadOutputArgs {
  output_ref: string;
  stream?: StreamName;
  offset?: number;
  limit?: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Every command this server has started and still remembers.
 *
 * A command outlives the request that started it: a long build keeps running
 * while the model polls it from later requests, and its output stays readable
 * for a while after it ends. That is why this lives for the whole process and
 * not inside a request.
 */
export class ExecRegistry {
  private readonly active = new Map<string, ExecSession>();
  /** Finished commands whose output can still be read, oldest first. */
  private readonly finished = new Map<string, ExecSession>();
  private starting = 0;
  private closed = false;

  get activeCount(): number {
    return this.active.size + this.starting;
  }

  async start(args: StartArgs): Promise<ExecResult> {
    this.prune();
    if (this.closed) {
      throw new ToolFailure('SESSION_CLOSED', 'The server is shutting down.', { category: 'runtime' });
    }
    if (this.activeCount >= MAX_ACTIVE_SESSIONS) {
      throw new ToolFailure('SESSION_LIMIT_REACHED', 'Execution session limit reached.', {
        category: 'runtime',
        retryable: true,
      });
    }
    const session = new ExecSession(randomBytes(18).toString('base64url'));
    session.owner = args.owner;
    session.command = args.cmd.split(/\s+/).join(' ').slice(0, 240);
    session.cwd = args.cwd;

    this.starting += 1;
    try {
      await this.launch(session, args);
    } finally {
      this.starting -= 1;
    }
    this.active.set(session.id, session);

    if (args.stdin) this.write(session, args.stdin, false);
    if (args.close_stdin) this.closeStdin(session);

    const deadline = Date.now() + Math.max(0, Math.min(args.yield_time_ms ?? 10000, 30000));
    while (session.running && Date.now() < deadline && !args.signal?.aborted) {
      await sleep(POLL_MS);
    }
    if (args.signal?.aborted && session.running) {
      // The client gave up on the call before it learned the session id, so nothing will ever poll or stop
      // this command: stop it and everything it started, as the reference does.
      session.terminating = true;
      session.signalName = 'SIGKILL';
      await stopTree(session.child!, 'KILL');
      await this.waitForExit(session, 2000);
    }
    const snapshot = this.snapshot(session, args);
    snapshot.elapsed_ms = (session.completedAt ?? Date.now()) - session.startedAt;
    addDiagnostics(snapshot, session);
    return formatSessionOutput(session, snapshot, args);
  }

  /** Send input to a running command, or just wait for more output when `chars` is empty. */
  async writeStdin(args: WriteArgs, owner: string | null): Promise<ExecResult> {
    const session = this.find(args.session_id, owner, 'Session not found; stdin access denied.');
    const chars = args.chars ?? '';
    if (!session.running) {
      if (chars) {
        throw new ToolFailure('SESSION_CLOSED', 'Session is closed; stdin write blocked.', { category: 'runtime' });
      }
      return formatSessionOutput(session, this.snapshot(session, args), args);
    }
    if (chars) this.write(session, chars, true);
    if (args.close_stdin) this.closeStdin(session);

    const seen = cursorOf(args) ?? { ...session.lastRead };
    const deadline = Date.now() + (args.yield_time_ms ?? 10000);
    let firstOutputAt: number | null = null;
    while (session.running && Date.now() < deadline) {
      await sleep(POLL_MS);
      if (!session.hasOutputAfter(seen)) continue;
      // A plain poll returns on the first output. After typing, wait a moment so the whole reply arrives together.
      if (!chars) break;
      firstOutputAt ??= Date.now();
      if (Date.now() - firstOutputAt >= 50) break;
    }
    return formatSessionOutput(session, this.snapshot(session, args), args);
  }

  async kill(args: KillArgs, owner: string | null): Promise<ExecResult> {
    const session = this.find(args.session_id, owner, 'Session not found; stdin access denied.');
    const requested = args.signal ?? 'TERM';
    let force = requested === 'KILL';
    let status: string;
    let killed = false;
    if (session.running) {
      session.terminating = true;
      session.signalName = `SIG${requested}`;
      await stopTree(session.child!, requested);
      let exited = await this.waitForExit(session, args.wait_ms ?? 5000);
      if (!exited && !force) {
        force = true;
        session.signalName = 'SIGKILL';
        await stopTree(session.child!, 'KILL');
        exited = await this.waitForExit(session, 2000);
      }
      killed = exited;
      status = exited ? (force ? 'killed' : 'terminated') : 'terminating';
    } else {
      status = 'exited';
    }
    const snapshot = this.snapshot(session, args);
    // The session is kept (its output stays readable), so it is never evicted here.
    Object.assign(snapshot, { killed, status, evicted: false, signal_sent: force ? 'SIGKILL' : `SIG${requested}` });
    const result = formatSessionOutput(session, snapshot, args);
    if (status === 'terminating') {
      result.warnings = [
        ...((result.warnings as string[] | undefined) ?? []),
        'Process did not exit after TERM/SIGKILL; session retained for retry.',
      ];
      result.next_action = 'retry kill_session';
    }
    // A stopped command stays among the finished ones, so the output it produced can still be read.
    return result;
  }

  /** Page through the retained output of one stream by byte offset. */
  readOutput(args: ReadOutputArgs, owner: string | null): Record<string, unknown> {
    const match = /^session:([^:]+):(full|stdout|stderr)$/.exec(args.output_ref);
    if (!match) {
      throw new ToolFailure('INVALID_ARGUMENT', 'output_ref must look like session:<id>:stdout or session:<id>:stderr.', {
        category: 'validation',
      });
    }
    const session = this.find(match[1]!, owner, 'Output session not found.', 'runtime');
    const refStream = match[2] as StreamName | 'full';
    if (refStream !== 'full' && args.stream && args.stream !== refStream) {
      throw new ToolFailure('INVALID_ARGUMENT', 'stream does not match output_ref.', { category: 'validation' });
    }
    const stream: StreamName = refStream === 'full' ? (args.stream ?? 'stdout') : refStream;
    const buffer = session[stream];
    const requestedOffset = Math.max(0, args.offset ?? 0);
    const offset = Math.max(requestedOffset, buffer.startOffset);
    const limit = Math.max(1, Math.min(args.limit ?? EXEC_PREVIEW_BYTES, SESSION_BUFFER_BYTES));
    const chunk = buffer.since(offset).subarray(0, limit);
    const nextOffset = offset + chunk.length < buffer.totalBytes ? offset + chunk.length : null;
    const omitted = Math.max(0, buffer.startOffset - requestedOffset);
    const warnings: string[] = [];
    if (omitted > 0) warnings.push(`${stream} offset skipped dropped bytes`);
    if (buffer.droppedBytes > 0) warnings.push(`older ${stream} output was dropped from the rolling session buffer`);
    if (refStream === 'full') {
      warnings.push('legacy full output_ref defaults to stdout; use output_refs for stable stream paging');
    }
    const streamRef = outputRef(session.id, stream);
    return {
      output_ref: args.output_ref,
      stream_output_ref: streamRef,
      stream,
      offset,
      requested_offset: requestedOffset,
      limit,
      content: chunk.toString('utf8'),
      next_offset: nextOffset,
      total_retained_bytes: buffer.data.length,
      retained_start_offset: buffer.startOffset,
      total_stream_bytes: buffer.totalBytes,
      stdout_dropped_bytes: session.stdout.droppedBytes,
      stderr_dropped_bytes: session.stderr.droppedBytes,
      stream_dropped_bytes: buffer.droppedBytes,
      omitted_bytes: omitted,
      truncated: nextOffset !== null,
      ok: true,
      warnings,
      ...(nextOffset === null ? {} : { next_action: readOutputAction(streamRef, nextOffset, limit) }),
    };
  }

  /** Stop everything. Called when the server shuts down, so no command is left running without an owner. */
  async close(): Promise<void> {
    this.closed = true;
    const running = [...this.active.values()];
    this.active.clear();
    this.finished.clear();
    await Promise.all(running.map((session) => (session.child ? stopTree(session.child, 'KILL') : undefined)));
  }

  /** Register a session directly. Tests use this to check formatting without starting a process. */
  adopt(session: ExecSession): void {
    (session.running ? this.active : this.finished).set(session.id, session);
  }

  private async launch(session: ExecSession, args: StartArgs): Promise<void> {
    const shell = await shellCommand(args.cmd);
    const child = spawnShell(shell, args.cwd, { ...process.env, ...args.env });
    session.child = child;
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', (error: NodeJS.ErrnoException) => {
        reject(
          new ToolFailure('EXECUTABLE_NOT_FOUND', `Could not start the shell (${shell.name}): ${error.message}`, {
            category: 'runtime',
          }),
        );
      });
    });
    session.startedAt = Date.now();
    child.stdout!.on('data', (chunk: Buffer) => session.stdout.append(chunk));
    child.stderr!.on('data', (chunk: Buffer) => session.stderr.append(chunk));
    // A command that exits while input is being written must not crash the server.
    child.stdin!.on('error', () => {
      session.stdinClosed = true;
    });

    const timeoutMs = Math.max(1, Math.min(args.timeout_ms ?? 30000, 600000));
    const timer = setTimeout(() => {
      if (!session.running) return;
      session.timedOut = true;
      void stopTree(child, 'KILL');
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      const finish = () => {
        if (!session.running) return;
        session.exitCode = code;
        if (signal && session.signalName === null) session.signalName = signal;
        session.terminating = false;
        session.completedAt = Date.now();
        if (this.active.delete(session.id)) {
          this.finished.set(session.id, session);
          this.evict();
        }
      };
      // `close` means both pipes were read to the end. A program the command left running in the
      // background can hold a pipe open indefinitely, so do not wait for it longer than a moment.
      child.once('close', finish);
      setTimeout(finish, 250).unref();
    });
  }

  private write(session: ExecSession, chars: string, strict: boolean): void {
    const stdin = session.child?.stdin;
    if (session.stdinClosed || !stdin || stdin.destroyed || !stdin.writable) {
      if (strict || session.running) {
        throw new ToolFailure('SESSION_CLOSED', 'Session stdin is closed.', { category: 'runtime' });
      }
      return;
    }
    stdin.write(chars, 'utf8');
  }

  private closeStdin(session: ExecSession): void {
    if (session.stdinClosed) return;
    session.stdinClosed = true;
    session.child?.stdin?.end();
  }

  private snapshot(session: ExecSession, args: SnapshotArgs) {
    const cursor = cursorOf(args);
    return session.snapshot(args.max_output_bytes ?? 65536, {
      ...(cursor ? { afterCursor: cursor } : {}),
      outputMode: args.output_mode ?? 'delta',
      tailLines: args.tail_lines ?? 20,
    });
  }

  private async waitForExit(session: ExecSession, waitMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, waitMs);
    while (session.running && Date.now() < deadline) {
      await sleep(POLL_MS);
    }
    return !session.running;
  }

  /** A session is visible only to the caller that started it; to anyone else it does not exist. */
  private find(id: string, owner: string | null, message: string, category: 'not_found' | 'runtime' = 'not_found'): ExecSession {
    this.prune();
    const session = this.active.get(id) ?? this.finished.get(id);
    if (!session || session.owner !== owner) {
      throw new ToolFailure('SESSION_NOT_FOUND', message, { category });
    }
    return session;
  }

  private prune(): void {
    const cutoff = Date.now() - RETAINED_TTL_MS;
    for (const [id, session] of this.finished) {
      if (session.completedAt !== null && session.completedAt < cutoff) this.finished.delete(id);
    }
    this.evict();
  }

  /** Forget the oldest finished commands once too many, or too much output, is being kept. */
  private evict(): void {
    const total = () => [...this.active.values(), ...this.finished.values()].reduce((sum, session) => sum + session.retainedBytes, 0);
    while (this.finished.size > 0 && (this.finished.size > MAX_RETAINED_SESSIONS || total() > MAX_RETAINED_BYTES)) {
      this.finished.delete(this.finished.keys().next().value!);
    }
  }
}

function cursorOf(args: SnapshotArgs): Cursor | undefined {
  if (args.after_cursor === undefined) return undefined;
  return { stdout: Math.max(0, args.after_cursor.stdout ?? 0), stderr: Math.max(0, args.after_cursor.stderr ?? 0) };
}
