import { appendFile, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

/** Which chat product a caller is. Read from the name it registered with and its user agent. */
export type Platform = 'chatgpt' | 'gemini' | 'claude' | 'other' | 'local';

export interface Caller {
  /** The OAuth client id, or null when the server runs without a login. */
  id: string | null;
  /** The name the client registered with, e.g. `ChatGPT`. */
  name: string | null;
  platform: Platform;
}

/** One tool call, from the moment it starts. */
export interface ActivityEvent {
  /** Unique, increasing, kept across restarts. */
  id: number;
  /** Changes whenever the event does; see `ActivityLog.since`. Not kept across restarts. */
  rev: number;
  /** When the call started. */
  time: string;
  tool: string;
  caller: Caller;
  /** The short reason the model gave, for the tools that ask for one. */
  intent: string | null;
  /** The arguments, with long values shortened. */
  args: Record<string, unknown>;
  status: 'running' | 'ok' | 'error';
  duration_ms: number | null;
  error: { code: string; message: string } | null;
  /** The beginning of the text the model received. */
  summary: string | null;
}

export type ActivityOutcome =
  | { ok: true; text: string }
  | { ok: false; code: string; message: string; text: string };

export interface ActivityHandle {
  finish(outcome: ActivityOutcome): void;
}

export interface ActivityPage {
  /** Pass this back as `since` to get only what changed after this answer. */
  revision: number;
  events: ActivityEvent[];
}

const ARG_STRING_LIMIT = 2_000;
const ARG_ARRAY_LIMIT = 50;
const SUMMARY_LIMIT = 4_000;
/** Events kept in memory for the status page. */
const MEMORY_LIMIT = 2_000;
/** Events read back from disk at startup. */
const LOAD_LIMIT = 1_000;
const RETENTION_DAYS = 7;
const DAY_FILE = /^(\d{4}-\d\d-\d\d)\.jsonl$/;

/**
 * What the models did through this server, for the person who owns it.
 *
 * Recent events stay in memory for the status page. Finished events are also
 * appended to one file per day, kept for a week, so the history survives a
 * restart. Writing is best effort: a full disk must never fail a tool call.
 */
export class ActivityLog {
  private readonly dir: string | null;
  private readonly events: ActivityEvent[] = [];
  private nextId = 1;
  private revision = 0;
  private writing: Promise<void> = Promise.resolve();
  private prunedFor = '';
  private warned = false;

  private constructor(dir: string | null) {
    this.dir = dir;
  }

  /** `dir` holds the day files; null keeps everything in memory. */
  static async open(dir: string | null): Promise<ActivityLog> {
    const log = new ActivityLog(dir);
    if (dir !== null) {
      await mkdir(dir, { recursive: true });
      await log.prune(today());
      for (const event of await readRecent(dir)) {
        log.events.push({ ...event, rev: ++log.revision });
        log.nextId = Math.max(log.nextId, event.id + 1);
      }
    }
    return log;
  }

  start(tool: string, caller: Caller, args: Record<string, unknown>): ActivityHandle {
    const { intent, ...rest } = args;
    const event: ActivityEvent = {
      id: this.nextId++,
      rev: ++this.revision,
      time: new Date().toISOString(),
      tool,
      caller,
      intent: typeof intent === 'string' && intent ? clip(intent, ARG_STRING_LIMIT) : null,
      args: shorten(rest, 0) as Record<string, unknown>,
      status: 'running',
      duration_ms: null,
      error: null,
      summary: null,
    };
    this.events.push(event);
    if (this.events.length > MEMORY_LIMIT) this.events.splice(0, this.events.length - MEMORY_LIMIT);
    const began = performance.now();
    let finished = false;
    return {
      finish: (outcome) => {
        if (finished) return;
        finished = true;
        event.status = outcome.ok ? 'ok' : 'error';
        event.duration_ms = Math.round(performance.now() - began);
        event.error = outcome.ok ? null : { code: outcome.code, message: clip(outcome.message, ARG_STRING_LIMIT) };
        event.summary = outcome.text ? clip(outcome.text, SUMMARY_LIMIT) : null;
        event.rev = ++this.revision;
        this.persist(event);
      },
    };
  }

  /** Events that started or changed after `revision`, oldest first, at most the newest `limit` of them. */
  since(revision: number, limit = 500): ActivityPage {
    const changed = this.events.filter((event) => event.rev > revision);
    return { revision: this.revision, events: changed.slice(-limit) };
  }

  /** Resolves when everything recorded so far has been written. */
  flush(): Promise<void> {
    return this.writing;
  }

  private persist(event: ActivityEvent): void {
    const dir = this.dir;
    if (dir === null) return;
    const { rev: _rev, ...stored } = event;
    const line = `${JSON.stringify(stored)}\n`;
    const day = event.time.slice(0, 10);
    this.writing = this.writing
      .then(async () => {
        if (day !== this.prunedFor) await this.prune(day);
        await appendFile(path.join(dir, `${day}.jsonl`), line);
      })
      .catch((error: unknown) => {
        if (this.warned) return;
        this.warned = true;
        console.error(`activity log: could not write to ${dir}: ${(error as Error).message}`);
      });
  }

  /** Delete day files older than the retention period, once per day. */
  private async prune(day: string): Promise<void> {
    this.prunedFor = day;
    const cutoff = new Date(Date.parse(`${day}T00:00:00Z`) - RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
    for (const name of await readdir(this.dir!).catch(() => [])) {
      const match = DAY_FILE.exec(name);
      if (match && match[1]! < cutoff) await rm(path.join(this.dir!, name), { force: true }).catch(() => undefined);
    }
  }
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** The newest events on disk, oldest first. Lines that cannot be read are skipped. */
async function readRecent(dir: string): Promise<Omit<ActivityEvent, 'rev'>[]> {
  const days = (await readdir(dir)).filter((name) => DAY_FILE.test(name)).sort().reverse();
  const collected: Omit<ActivityEvent, 'rev'>[] = [];
  for (const name of days) {
    const lines = (await readFile(path.join(dir, name), 'utf8').catch(() => '')).split('\n');
    for (let index = lines.length - 1; index >= 0 && collected.length < LOAD_LIMIT; index -= 1) {
      try {
        const event = JSON.parse(lines[index]!) as Omit<ActivityEvent, 'rev'>;
        if (typeof event.id === 'number' && typeof event.tool === 'string') collected.push(event);
      } catch {
        // An empty or half-written line.
      }
    }
    if (collected.length >= LOAD_LIMIT) break;
  }
  return collected.reverse();
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}… (${text.length - limit} more characters)`;
}

/** A copy small enough to keep: long strings and arrays are cut, deep nesting is summarized. */
function shorten(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return clip(value, ARG_STRING_LIMIT);
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= 4) return Array.isArray(value) ? `[${value.length} items]` : '{…}';
  if (Array.isArray(value)) {
    const kept = value.slice(0, ARG_ARRAY_LIMIT).map((item) => shorten(item, depth + 1));
    if (value.length > ARG_ARRAY_LIMIT) kept.push(`… ${value.length - ARG_ARRAY_LIMIT} more`);
    return kept;
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shorten(item, depth + 1)]));
}
