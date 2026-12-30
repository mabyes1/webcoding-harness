import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** A browser extension the owner allowed to take browser jobs. */
export interface Pairing {
  id: string;
  /** What the extension called itself, e.g. `Chrome 158 on Windows`. */
  name: string;
  /** `chrome-extension://<id>`: the token is accepted only from this extension. */
  origin: string;
  created_at: string;
  last_seen_at: string | null;
}

interface StoredPairing extends Pairing {
  token_sha256: string;
}

/** A request the owner has not answered yet. */
export interface PairingRequest {
  id: string;
  /** Shown both by the extension and on the status page, so the owner can tell it is theirs. */
  code: string;
  name: string;
  origin: string;
  requested_at: string;
}

interface OpenRequest extends PairingRequest {
  expires: number;
  /** Tells the waiting extension the answer. */
  answer(result: { approved: true; pairing: Pairing; token: string } | { approved: false }): void;
}

const REQUEST_TTL_MS = 5 * 60_000;
const MAX_OPEN_REQUESTS = 5;

const digest = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * Which browser extensions may act for the owner.
 *
 * An extension asks; the owner sees the request and its code on the status
 * page and allows or refuses it. An allowed extension receives a random token
 * that it presents on every later connection; only its SHA-256 is stored, and
 * it is honored only from the extension that received it.
 */
export class BrowserPairings {
  private readonly file: string | null;
  private pairings: StoredPairing[];
  private readonly requests = new Map<string, OpenRequest>();
  private saveQueue: Promise<void> = Promise.resolve();

  private constructor(file: string | null, pairings: StoredPairing[]) {
    this.file = file;
    this.pairings = pairings;
  }

  /** `file` keeps the pairings across restarts; null keeps them in memory. */
  static async open(file: string | null): Promise<BrowserPairings> {
    let pairings: StoredPairing[] = [];
    if (file !== null) {
      try {
        const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
        if (Array.isArray(parsed)) pairings = parsed.filter(isStoredPairing);
      } catch {
        // No file yet, or an unreadable one: no browser is paired.
      }
    }
    return new BrowserPairings(file, pairings);
  }

  list(): Pairing[] {
    return this.pairings.map(({ token_sha256: _digest, ...pairing }) => pairing);
  }

  pending(): PairingRequest[] {
    this.expire();
    return [...this.requests.values()].map(({ expires: _expires, answer: _answer, ...request }) => request);
  }

  /**
   * An extension asks to be paired. A newer request from the same extension
   * replaces its older one. Returns null when too many requests are open.
   */
  request(name: string, origin: string, answer: OpenRequest['answer']): PairingRequest | null {
    this.expire();
    for (const open of this.requests.values()) {
      if (open.origin === origin) this.close(open.id, { approved: false });
    }
    if (this.requests.size >= MAX_OPEN_REQUESTS) return null;
    const request: OpenRequest = {
      id: randomUUID(),
      code: String(randomInt(0, 10_000)).padStart(4, '0'),
      name: name.slice(0, 120) || 'Browser',
      origin,
      requested_at: new Date().toISOString(),
      expires: Date.now() + REQUEST_TTL_MS,
      answer,
    };
    this.requests.set(request.id, request);
    return this.pending().find((open) => open.id === request.id)!;
  }

  /** The extension went away before the owner answered. */
  withdraw(id: string): void {
    this.requests.delete(id);
  }

  /** The owner allows a request. Returns null when it no longer exists. */
  async approve(id: string): Promise<Pairing | null> {
    this.expire();
    const request = this.requests.get(id);
    if (!request) return null;
    this.requests.delete(id);
    const token = randomBytes(32).toString('base64url');
    const stored: StoredPairing = {
      id: randomUUID(),
      name: request.name,
      origin: request.origin,
      created_at: new Date().toISOString(),
      last_seen_at: null,
      token_sha256: digest(token),
    };
    // One pairing per extension: pairing again replaces the earlier one.
    this.pairings = [...this.pairings.filter((pairing) => pairing.origin !== request.origin), stored];
    await this.save();
    const { token_sha256: _digest, ...pairing } = stored;
    request.answer({ approved: true, pairing, token });
    return pairing;
  }

  /** The owner refuses a request. */
  deny(id: string): boolean {
    return this.close(id, { approved: false });
  }

  async remove(id: string): Promise<boolean> {
    const before = this.pairings.length;
    this.pairings = this.pairings.filter((pairing) => pairing.id !== id);
    if (this.pairings.length === before) return false;
    await this.save();
    return true;
  }

  /** The pairing a token belongs to, when it is presented by the extension it was given to. */
  async verify(token: string, origin: string): Promise<Pairing | null> {
    const presented = Buffer.from(digest(token), 'hex');
    const match = this.pairings.find(
      (pairing) =>
        pairing.origin === origin && timingSafeEqual(Buffer.from(pairing.token_sha256, 'hex'), presented),
    );
    if (!match) return null;
    match.last_seen_at = new Date().toISOString();
    await this.save();
    const { token_sha256: _digest, ...pairing } = match;
    return pairing;
  }

  private close(id: string, result: { approved: false }): boolean {
    const request = this.requests.get(id);
    if (!request) return false;
    this.requests.delete(id);
    request.answer(result);
    return true;
  }

  private expire(): void {
    const now = Date.now();
    for (const request of [...this.requests.values()]) {
      if (request.expires <= now) this.close(request.id, { approved: false });
    }
  }

  private save(): Promise<void> {
    if (this.file === null) return Promise.resolve();
    const file = this.file;
    const run = this.saveQueue.then(async () => {
      await mkdir(path.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(this.pairings, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, file);
    });
    this.saveQueue = run.catch(() => undefined);
    return run;
  }
}

function isStoredPairing(value: unknown): value is StoredPairing {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    typeof record.name === 'string' &&
    typeof record.origin === 'string' &&
    typeof record.token_sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(record.token_sha256)
  );
}
