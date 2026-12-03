import { randomUUID } from 'node:crypto';
import type { Caller } from './activity.ts';

export type HelpReason =
  | 'permission_blocked'
  | 'gui_required'
  | 'physical_action'
  | 'faster_by_human'
  | 'need_information'
  | 'need_decision'
  | 'other';

/** A small step a model asked the human to do, as the status page shows it. */
export interface HelpRequest {
  id: string;
  /** Which assistant asks. */
  caller: Caller;
  reason: HelpReason;
  request: string;
  expected_result: string;
  return_to_agent: string;
  /** `blocking`: the model cannot go on without it. */
  mode: 'prefer_human' | 'blocking';
  /**
   * `admin_code`: a model asks for Admin YOLO, and the owner approves by entering the code from their
   * authenticator app in the window or on the status page. The code never passes through the model.
   */
  kind?: 'help' | 'admin_code';
  /** For `admin_code`: how long Admin YOLO is to stay open. */
  minutes?: number;
  created_at: string;
  /** When the model stops waiting, unless the human is still typing. */
  deadline: string;
}

export interface HelpAnswer {
  /** `done` with the human's reply, `skip` when they declined, `timeout` when nobody answered in time. */
  outcome: 'done' | 'skip' | 'timeout' | 'cancelled';
  answer: string;
  /** Where the owner answered: the tray's window on the desktop, or the status page. */
  via?: 'desktop' | 'web';
}

interface Waiting {
  request: HelpRequest;
  timeoutMs: number;
  timer: NodeJS.Timeout;
  settle(answer: HelpAnswer): void;
}

/**
 * Questions from the models to the person who owns the server. A question
 * waits here until the owner answers it on the status page (the tray icon
 * points them there), until its time runs out, or until the model gives up
 * on the call. Typing an answer keeps it open.
 */
export class HelpDesk {
  /** Whether anyone can see the questions: false when this server has no status page. */
  reachable = false;
  /** When the tray icon last looked at the status; while it does, each question also opens a window on the desktop. */
  desktopSeenAt = 0;

  /** The tray is running and will show a question in a window within a couple of seconds. */
  desktopAvailable(): boolean {
    return Date.now() - this.desktopSeenAt < 6000;
  }
  readonly #waiting = new Map<string, Waiting>();

  pending(): HelpRequest[] {
    return [...this.#waiting.values()].map((waiting) => waiting.request);
  }

  ask(
    question: Omit<HelpRequest, 'id' | 'created_at' | 'deadline'>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<HelpAnswer> {
    return new Promise((resolve) => {
      const now = Date.now();
      const request: HelpRequest = {
        ...question,
        id: randomUUID(),
        created_at: new Date(now).toISOString(),
        deadline: new Date(now + timeoutMs).toISOString(),
      };
      const settle = (answer: HelpAnswer) => {
        const waiting = this.#waiting.get(request.id);
        if (!waiting) return;
        clearTimeout(waiting.timer);
        this.#waiting.delete(request.id);
        signal?.removeEventListener('abort', onAbort);
        resolve(answer);
      };
      const onAbort = () => settle({ outcome: 'cancelled', answer: '' });
      this.#waiting.set(request.id, {
        request,
        timeoutMs,
        timer: setTimeout(() => settle({ outcome: 'timeout', answer: '' }), timeoutMs),
        settle,
      });
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** The owner's answer. False when the question is gone (answered, timed out or abandoned). */
  answer(id: string, outcome: 'done' | 'skip', answer: string, via: 'desktop' | 'web' = 'web'): boolean {
    const waiting = this.#waiting.get(id);
    if (!waiting) return false;
    waiting.settle({ outcome, answer, via });
    return true;
  }

  /** The owner is typing an answer: give them the full time again. */
  touch(id: string): boolean {
    const waiting = this.#waiting.get(id);
    if (!waiting) return false;
    clearTimeout(waiting.timer);
    waiting.timer = setTimeout(() => waiting.settle({ outcome: 'timeout', answer: '' }), waiting.timeoutMs);
    waiting.request.deadline = new Date(Date.now() + waiting.timeoutMs).toISOString();
    return true;
  }
}
