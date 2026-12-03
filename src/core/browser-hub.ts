import { randomUUID } from 'node:crypto';
import { ToolFailure } from './errors.ts';

/** One browser, through its extension, as the hub sees it. The transport lives elsewhere. */
export interface BrowserLink {
  /** The pairing this browser authenticated with. One connection per pairing. */
  readonly pairingId: string;
  readonly name: string;
  /** `chrome`, `msedge`, … as the extension reports it. */
  readonly browser: string;
  readonly extensionVersion: string;
  send(message: Record<string, unknown>): void;
  close(reason: string): void;
}

export interface BrowserInfo {
  pairing_id: string;
  name: string;
  browser: string;
  extension_version: string;
  connected_at: string;
}

export interface DispatchOptions {
  /** How long to wait for the extension's answer. */
  timeoutMs?: number;
  /** Abandons the wait, e.g. when the MCP request is cancelled. The extension is told to stop. */
  signal?: AbortSignal;
}

interface Connected {
  link: BrowserLink;
  connectedAt: Date;
}

interface PendingJob {
  pairingId: string;
  resolve(response: Record<string, unknown>): void;
  reject(error: Error): void;
}

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * The browsers connected through the extension, and the jobs sent to them.
 *
 * A job is one request for the extension (open a tab, read a page, click);
 * the hub sends it to a connected browser and resolves when that browser
 * answers, fails, disconnects or runs out of time.
 */
export class BrowserHub {
  private readonly connected = new Map<string, Connected>();
  private readonly jobs = new Map<string, PendingJob>();

  /** A browser authenticated. A connection for the same pairing that is still open is replaced. */
  attach(link: BrowserLink): void {
    const previous = this.connected.get(link.pairingId);
    if (previous) {
      this.connected.delete(link.pairingId);
      previous.link.close('replaced by a new connection from the same browser');
      this.failJobs(link.pairingId, 'BROWSER_DISCONNECTED', 'The browser reconnected before answering.');
    }
    this.connected.set(link.pairingId, { link, connectedAt: new Date() });
  }

  /** The connection ended. Its unanswered jobs fail. */
  detach(link: BrowserLink): void {
    if (this.connected.get(link.pairingId)?.link !== link) return;
    this.connected.delete(link.pairingId);
    this.failJobs(link.pairingId, 'BROWSER_DISCONNECTED', 'The browser disconnected before answering.');
  }

  /** Drop a pairing's connection, e.g. when the owner removes the pairing. */
  disconnect(pairingId: string, reason: string): void {
    const entry = this.connected.get(pairingId);
    if (!entry) return;
    this.detach(entry.link);
    entry.link.close(reason);
  }

  /** An answer from a browser. Answers to jobs it was not sent are ignored. */
  answer(link: BrowserLink, jobId: string, response: Record<string, unknown>): void {
    const job = this.jobs.get(jobId);
    if (!job || job.pairingId !== link.pairingId) return;
    this.jobs.delete(jobId);
    job.resolve(response);
  }

  list(): BrowserInfo[] {
    return [...this.connected.values()].map(({ link, connectedAt }) => ({
      pairing_id: link.pairingId,
      name: link.name,
      browser: link.browser,
      extension_version: link.extensionVersion,
      connected_at: connectedAt.toISOString(),
    }));
  }

  /** Send a job to the most recently connected browser and wait for its answer. */
  dispatch(request: Record<string, unknown>, options: DispatchOptions = {}): Promise<Record<string, unknown>> {
    const target = [...this.connected.values()].at(-1);
    if (!target) {
      return Promise.reject(
        new ToolFailure('BROWSER_NOT_CONNECTED', 'No browser is connected.', {
          category: 'runtime',
          retryable: true,
          details: {
            recovery:
              'Ask the user to open Chrome with the WebCoding Harness extension installed and paired; the status page shows paired browsers.',
          },
        }),
      );
    }
    if (options.signal?.aborted) {
      return Promise.reject(cancelled());
    }
    const id = randomUUID();
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.jobs.delete(id);
      };
      const timer = setTimeout(() => {
        finish();
        target.link.send({ type: 'cancel', id });
        reject(
          new ToolFailure('BROWSER_TIMEOUT', `The browser did not answer within ${Math.round(timeoutMs / 1000)} s.`, {
            category: 'runtime',
            retryable: false,
            details: { recovery: 'Observe the page before repeating anything: the action may have happened.' },
          }),
        );
      }, timeoutMs);
      const onAbort = () => {
        finish();
        target.link.send({ type: 'cancel', id });
        reject(cancelled());
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.jobs.set(id, {
        pairingId: target.link.pairingId,
        resolve: (response) => {
          finish();
          resolve(response);
        },
        reject: (error) => {
          finish();
          reject(error);
        },
      });
      target.link.send({ type: 'job', id, request });
    });
  }

  private failJobs(pairingId: string, code: string, message: string): void {
    for (const job of [...this.jobs.values()]) {
      if (job.pairingId !== pairingId) continue;
      job.reject(
        new ToolFailure(code, message, {
          category: 'runtime',
          retryable: false,
          details: { recovery: 'Observe the page before repeating anything: the action may have happened.' },
        }),
      );
    }
  }
}

function cancelled(): ToolFailure {
  return new ToolFailure('BROWSER_CANCELLED', 'The request was cancelled before the browser answered.', {
    category: 'runtime',
    retryable: false,
  });
}
