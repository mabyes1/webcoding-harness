import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { access, mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { DesktopDriver } from '../core/desktop.ts';
import { ToolFailure } from '../core/errors.ts';

const SOURCE = fileURLToPath(new URL('../../scripts/windows/desktop/WebCodingDesktop.cs', import.meta.url));
const NAME = 'WebCodingDesktop';
/** The helper keeps the numbered controls in memory; after this long without a call it is not worth its memory. */
const IDLE_MS = 30 * 60_000;

const exists = (file: string) => access(file).then(() => true, () => false);

/**
 * Builds the helper with the C# compiler that ships with Windows, once per
 * version of its source: the file name carries a hash of it.
 */
export async function buildDesktopHelper(binDir: string): Promise<string> {
  const hash = createHash('sha256').update(await readFile(SOURCE)).digest('hex').slice(0, 12);
  const target = path.join(binDir, `${NAME}-${hash}.exe`);
  if (await exists(target)) return target;
  await mkdir(binDir, { recursive: true });
  const windows = process.env.SystemRoot ?? 'C:\\Windows';
  let framework = path.join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  if (!(await exists(path.join(framework, 'csc.exe')))) framework = path.join(windows, 'Microsoft.NET', 'Framework', 'v4.0.30319');
  // Built under another name first, so a second server never starts half a program.
  const draft = path.join(binDir, `${NAME}-${randomBytes(6).toString('hex')}.tmp`);
  const args = [
    '/nologo',
    '/target:exe',
    '/optimize+',
    `/out:${draft}`,
    ...['System.Drawing', 'System.Web.Extensions', 'System.Core'].map((name) => `/r:${name}.dll`),
    SOURCE,
  ];
  await new Promise<void>((resolve, reject) => {
    execFile(path.join(framework, 'csc.exe'), args, { windowsHide: true, timeout: 60_000 }, (error, stdout) =>
      error
        ? reject(new ToolFailure('DESKTOP_UNAVAILABLE', `The desktop helper could not be built: ${stdout.trim() || error.message}`, { category: 'runtime' }))
        : resolve(),
    );
  });
  await rename(draft, target).catch(async (error: unknown) => {
    await rm(draft, { force: true });
    if (!(await exists(target))) throw error;
  });
  // Older versions; one that is still running stays until the next build.
  for (const file of await readdir(binDir)) {
    if (/^WebCodingDesktop-[0-9a-f]{12}\.exe$/.test(file) && path.join(binDir, file) !== target) {
      await rm(path.join(binDir, file), { force: true }).catch(() => undefined);
    }
  }
  return target;
}

interface Pending {
  id: number;
  resolve(result: unknown): void;
  reject(error: Error): void;
}

/** Talks to the helper process: one request at a time, and a new process when an app made the old one hang. */
export class WindowsDesktopDriver implements DesktopDriver {
  readonly #binDir: string;
  #child: ChildProcessWithoutNullStreams | null = null;
  #pending: Pending | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #nextId = 1;
  #idle: NodeJS.Timeout | null = null;
  #closed = false;
  generation = 0;

  constructor(binDir: string) {
    this.#binDir = binDir;
  }

  request<T>(method: string, params: Record<string, unknown>, options: { timeoutMs: number; firstNumber: number }): Promise<T> {
    const turn = this.#queue.then(() => this.#send(method, params, options));
    this.#queue = turn.catch(() => undefined);
    return turn as Promise<T>;
  }

  async #send(method: string, params: Record<string, unknown>, options: { timeoutMs: number; firstNumber: number }): Promise<unknown> {
    const child = this.#child ?? (await this.#start(options.firstNumber));
    if (this.#idle) clearTimeout(this.#idle);
    const id = this.#nextId++;
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          // UI Automation cannot be interrupted, only ended.
          this.#stop();
          reject(
            new ToolFailure('APP_NOT_RESPONDING', 'The app did not answer in time.', {
              category: 'runtime',
              retryable: true,
              details: { recovery: 'Element numbers are no longer valid. Inspect the window again before you repeat anything: the action may have happened.' },
            }),
          );
        }, options.timeoutMs);
        const settle = <A>(then: (value: A) => void) => (value: A) => {
          clearTimeout(timer);
          this.#pending = null;
          then(value);
        };
        this.#pending = { id, resolve: settle(resolve), reject: settle(reject) };
        child.stdin.write(`${JSON.stringify({ id, method, ...params })}\n`);
      });
    } finally {
      this.#pending = null;
      this.#idle = setTimeout(() => this.#stop(), IDLE_MS);
      this.#idle.unref();
    }
  }

  async #start(firstNumber: number): Promise<ChildProcessWithoutNullStreams> {
    if (this.#closed) throw new ToolFailure('DESKTOP_UNAVAILABLE', 'The server is shutting down.', { category: 'runtime' });
    const program = await buildDesktopHelper(this.#binDir);
    const windows = process.env.SystemRoot ?? 'C:\\Windows';
    const child = spawn(program, [String(firstNumber)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: path.join(windows, 'System32'),
      // It needs nothing else from this process.
      env: { SystemRoot: windows, WINDIR: windows },
    });
    this.generation += 1;
    this.#child = child;
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    const gone = (reason: string) => {
      if (this.#child !== child) return;
      this.#child = null;
      this.#pending?.reject(new ToolFailure('DESKTOP_UNAVAILABLE', `The desktop helper stopped: ${reason}`, { category: 'runtime', retryable: true }));
    };
    child.once('error', (error) => gone(error.message));
    child.once('exit', (code) => gone(`exit code ${code}`));
    createInterface({ input: child.stdout }).on('line', (line) => {
      const pending = this.#pending;
      if (this.#child !== child || !pending) return;
      let reply: { id?: number; result?: unknown; error?: string; message?: string };
      try {
        reply = JSON.parse(line);
      } catch {
        return;
      }
      if (reply.id !== undefined && reply.id !== pending.id) return;
      if (reply.error) pending.reject(new ToolFailure(reply.error, reply.message ?? 'The desktop action failed.', { category: 'runtime' }));
      else pending.resolve(reply.result);
    });
    return child;
  }

  #stop(): void {
    const child = this.#child;
    this.#child = null;
    child?.kill();
  }

  close(): void {
    this.#closed = true;
    if (this.#idle) clearTimeout(this.#idle);
    this.#pending?.reject(new ToolFailure('DESKTOP_UNAVAILABLE', 'The server is shutting down.', { category: 'runtime' }));
    this.#stop();
  }
}
