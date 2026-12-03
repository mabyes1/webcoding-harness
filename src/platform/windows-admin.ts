import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ToolFailure } from '../core/errors.ts';

/** Where the installer puts the Admin YOLO helper, its secret and its folders. */
export const ADMIN_ROOT = 'C:\\ProgramData\\WebCodingHarness\\Admin';
export const ADMIN_TASK = 'WebCoding Harness Admin';

export interface AdminState {
  open: boolean;
  /** When the current opening ends (ISO), or null when closed. */
  expires_at: string | null;
  /** Until when wrong codes keep it locked (ISO), or null. */
  locked_until: string | null;
}

export interface AdminExecResult {
  exit_code: number;
  timed_out: boolean;
  duration_ms: number;
  stdout: string;
  stderr: string;
  /** The account the command ran as. */
  user: string;
}

interface AdminAnswer {
  ok: boolean;
  error?: string;
  message?: string;
  state?: AdminState;
  exec?: AdminExecResult;
}

export interface AdminBridgeOptions {
  root?: string;
  /** Starts the helper. By default the scheduled task, which runs it as SYSTEM. */
  trigger?: () => Promise<void>;
}

/**
 * The server's side of Admin YOLO. The server runs as the signed-in user and
 * cannot elevate; it leaves a request in the helper's queue, starts the
 * helper's scheduled task, and reads the answer the helper writes back. All
 * decisions (is the code right, is it open, how long) are the helper's.
 */
export class AdminBridge {
  readonly root: string;
  readonly #trigger: () => Promise<void>;
  #cached: (AdminState & { installed: boolean }) | null = null;

  constructor(options: AdminBridgeOptions = {}) {
    this.root = options.root ?? ADMIN_ROOT;
    this.#trigger = options.trigger ?? runScheduledTask;
  }

  async installed(): Promise<boolean> {
    return stat(path.join(this.root, 'requests')).then(
      (info) => info.isDirectory(),
      () => false,
    );
  }

  /** The state the helper last published, without starting it. */
  async publishedState(): Promise<(AdminState & { installed: boolean }) | null> {
    if (!(await this.installed())) {
      this.#cached = { installed: false, open: false, expires_at: null, locked_until: null };
      return this.#cached;
    }
    try {
      const saved = JSON.parse(await readFile(path.join(this.root, 'public', 'state.json'), 'utf8')) as AdminState;
      // An opening that has run out is closed even if the helper has not run since.
      const open = saved.open === true && saved.expires_at !== null && Date.parse(saved.expires_at) > Date.now();
      const locked = saved.locked_until !== null && Date.parse(saved.locked_until) > Date.now();
      this.#cached = { installed: true, open, expires_at: open ? saved.expires_at : null, locked_until: locked ? saved.locked_until : null };
    } catch {
      this.#cached = { installed: true, open: false, expires_at: null, locked_until: null };
    }
    return this.#cached;
  }

  /** The last known state, for the status page, refreshed in the background. */
  cachedState(): (AdminState & { installed: boolean }) | null {
    void this.publishedState().catch(() => undefined);
    return this.#cached;
  }

  async status(): Promise<AdminState> {
    return (await this.request({ kind: 'status' }, 30_000)).state!;
  }

  async open(code: string, minutes: number, reason: string): Promise<AdminState> {
    return (await this.request({ kind: 'open', code, minutes, reason }, 30_000)).state!;
  }

  async close(): Promise<AdminState> {
    return (await this.request({ kind: 'close' }, 30_000)).state!;
  }

  async exec(cmd: string, cwd: string, timeoutMs: number): Promise<{ state: AdminState; exec: AdminExecResult }> {
    const answer = await this.request({ kind: 'exec', cmd, cwd, timeout_ms: timeoutMs }, timeoutMs + 30_000);
    return { state: answer.state!, exec: answer.exec! };
  }

  async request(fields: Record<string, unknown>, waitMs: number): Promise<AdminAnswer> {
    if (!(await this.installed())) {
      throw new ToolFailure('ADMIN_NOT_INSTALLED', 'Admin YOLO is not installed on this computer.', {
        category: 'runtime',
        details: {
          recovery:
            'Tell the user: run scripts\\windows\\install-admin-yolo.ps1 from an administrator PowerShell, then add the setup key it prints to an authenticator app.',
        },
      });
    }
    const id = randomBytes(12).toString('base64url');
    await writeFile(path.join(this.root, 'requests', `${id}.json`), JSON.stringify({ id, ...fields }), { flag: 'wx' });
    await this.#trigger();
    const answerFile = path.join(this.root, 'public', 'responses', `${id}.json`);
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const text = await readFile(answerFile, 'utf8').catch(() => null);
      if (text !== null) {
        let answer: AdminAnswer;
        try {
          answer = JSON.parse(text.replace(/^\uFEFF/, '')) as AdminAnswer;
        } catch {
          // Still being written.
          await sleep(100);
          continue;
        }
        if (answer.state) this.#cached = { installed: true, ...answer.state };
        if (!answer.ok) {
          throw new ToolFailure(answer.error ?? 'ADMIN_FAILED', answer.message ?? 'The admin helper refused the request.', {
            category: answer.error === 'INVALID_REQUEST' ? 'validation' : 'permission',
            details: { ...(answer.state ? { state: answer.state } : {}) },
          });
        }
        return answer;
      }
      await sleep(100);
    }
    throw new ToolFailure('ADMIN_TIMEOUT', 'The admin helper did not answer in time.', {
      category: 'runtime',
      retryable: true,
      details: { recovery: 'Check the audit log in C:\\ProgramData\\WebCodingHarness\\Admin\\public before repeating anything.' },
    });
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `schtasks /run`: the task runs the helper as SYSTEM; the user may start it but not change it. */
function runScheduledTask(): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'schtasks.exe'), ['/run', '/tn', ADMIN_TASK], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let errors = '';
    child.stderr.on('data', (chunk) => (errors += String(chunk)));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(
            new ToolFailure('ADMIN_NOT_INSTALLED', `The admin helper's scheduled task could not be started: ${errors.trim() || `exit ${code}`}`, {
              category: 'runtime',
              details: { recovery: 'Tell the user to run scripts\\windows\\install-admin-yolo.ps1 as administrator again.' },
            }),
          ),
    );
  });
}
