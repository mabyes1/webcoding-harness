import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../core/errors.ts';

export const GRANT_TYPES = ['authorization_code', 'refresh_token'] as const;
export const RESPONSE_TYPES = ['code'] as const;
export const TOKEN_AUTH_METHODS = ['client_secret_basic', 'client_secret_post', 'none'] as const;
export type TokenAuthMethod = (typeof TOKEN_AUTH_METHODS)[number];

const MAX_REDIRECT_URIS = 10;
const MAX_CLIENTS = 1024;

export interface ClientRecord {
  client_id: string;
  redirect_uris: string[];
  token_endpoint_auth_method: TokenAuthMethod;
  client_name?: string;
  /** SHA-256 of the client secret. The secret itself is shown once, at registration. */
  secret_digest?: string;
  issued_at: number;
}

interface AccessRecord {
  digest: string;
  client_id: string;
  /** The resource the token was issued for. */
  audience: string;
  expires_at: number;
}

interface RefreshRecord {
  digest: string;
  client_id: string;
  /** Every refresh token descended from one login shares a family, so a stolen one can be cut off with all its successors. */
  family_id: string;
  audience: string;
  issued_at: number;
  expires_at: number;
  used_at: number | null;
  revoked: boolean;
}

interface StateFile {
  version: 1;
  clients: ClientRecord[];
  access_tokens: AccessRecord[];
  refresh_tokens: RefreshRecord[];
}

export class RegistrationError extends Error {}

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const seconds = () => Math.floor(Date.now() / 1000);

/**
 * Registered clients and the tokens issued to them.
 *
 * Tokens are random strings. Only their SHA-256 is kept, in memory and on
 * disk, so neither the state file nor a memory dump yields a usable token.
 * Everything here survives a restart, which is what lets a connector that was
 * set up once keep working.
 */
export class OAuthStore {
  private readonly file: string | null;
  private readonly clients = new Map<string, ClientRecord>();
  private readonly accessTokens = new Map<string, AccessRecord>();
  private readonly refreshTokens = new Map<string, RefreshRecord>();
  private writes: Promise<void> = Promise.resolve();

  private constructor(file: string | null) {
    this.file = file;
  }

  /** Pass `null` to keep everything in memory. */
  static async open(file: string | null): Promise<OAuthStore> {
    const store = new OAuthStore(file);
    if (file === null) return store;
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return store;
      throw error;
    }
    try {
      const state = JSON.parse(text) as Partial<StateFile>;
      for (const client of state.clients ?? []) store.clients.set(client.client_id, client);
      for (const token of state.access_tokens ?? []) store.accessTokens.set(token.digest, token);
      for (const token of state.refresh_tokens ?? []) store.refreshTokens.set(token.digest, token);
    } catch {
      // Every connector has to log in again, which is recoverable; refusing to start is not.
      console.error(`Ignoring unreadable OAuth state file ${file}; clients must authorize again.`);
    }
    return store;
  }

  // --- clients ----------------------------------------------------------------------------

  getClient(clientId: string): ClientRecord | undefined {
    return this.clients.get(clientId);
  }

  /** RFC 7591 dynamic registration. Returns the registration response, including a secret if one was issued. */
  async registerClient(metadata: Record<string, unknown>): Promise<Record<string, unknown>> {
    const redirectUris = validateRedirectUris(metadata.redirect_uris);
    const grantTypes = supportedSubset(metadata.grant_types, GRANT_TYPES, 'grant_types');
    const responseTypes = supportedSubset(metadata.response_types, RESPONSE_TYPES, 'response_types');
    const method = metadata.token_endpoint_auth_method === undefined ? 'none' : metadata.token_endpoint_auth_method;
    if (!TOKEN_AUTH_METHODS.includes(method as TokenAuthMethod)) {
      throw new RegistrationError('unsupported token_endpoint_auth_method');
    }
    if (this.clients.size >= MAX_CLIENTS && !this.evictIdleClient()) {
      throw new RegistrationError('dynamic client registration limit reached');
    }
    const secret = method === 'none' ? null : randomBytes(32).toString('base64url');
    const name = typeof metadata.client_name === 'string' ? metadata.client_name.trim().slice(0, 200) : '';
    const client: ClientRecord = {
      client_id: randomBytes(24).toString('base64url'),
      redirect_uris: redirectUris,
      token_endpoint_auth_method: method as TokenAuthMethod,
      ...(name ? { client_name: name } : {}),
      ...(secret ? { secret_digest: digest(secret) } : {}),
      issued_at: seconds(),
    };
    this.clients.set(client.client_id, client);
    await this.persist();
    return {
      client_id: client.client_id,
      client_id_issued_at: client.issued_at,
      redirect_uris: client.redirect_uris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: client.token_endpoint_auth_method,
      ...(name ? { client_name: name } : {}),
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    };
  }

  /** Did the client prove who it is, in the way it registered to? */
  authenticates(clientId: string, secret: string, presented: TokenAuthMethod): boolean {
    const client = this.clients.get(clientId);
    if (!client || client.token_endpoint_auth_method !== presented) return false;
    if (presented === 'none') return secret === '';
    return secret !== '' && client.secret_digest !== undefined && sameText(client.secret_digest, digest(secret));
  }

  // --- tokens -----------------------------------------------------------------------------

  async issueAccessToken(clientId: string, audience: string, ttlSeconds: number): Promise<string> {
    const token = `wch_at_${randomBytes(32).toString('base64url')}`;
    this.accessTokens.set(digest(token), { digest: digest(token), client_id: clientId, audience, expires_at: seconds() + ttlSeconds });
    this.pruneExpired();
    await this.persist();
    return token;
  }

  verifyAccessToken(token: string): { clientId: string; audience: string; expiresAt: number } | null {
    const record = this.accessTokens.get(digest(token));
    if (!record || record.expires_at <= seconds() || !this.clients.has(record.client_id)) return null;
    return { clientId: record.client_id, audience: record.audience, expiresAt: record.expires_at };
  }

  async issueRefreshToken(
    clientId: string,
    audience: string,
    ttlSeconds: number,
    familyId = randomBytes(24).toString('base64url'),
  ): Promise<{ token: string; expiresIn: number }> {
    const token = `wch_rt_${randomBytes(48).toString('base64url')}`;
    const now = seconds();
    this.refreshTokens.set(digest(token), {
      digest: digest(token),
      client_id: clientId,
      family_id: familyId,
      audience,
      issued_at: now,
      expires_at: now + ttlSeconds,
      used_at: null,
      revoked: false,
    });
    await this.persist();
    return { token, expiresIn: ttlSeconds };
  }

  /**
   * Use a refresh token once. A second use means someone else has a copy, so
   * the whole family is revoked and the client has to log in again.
   */
  async consumeRefreshToken(token: string, clientId: string): Promise<{ familyId: string; audience: string } | null> {
    const record = this.refreshTokens.get(digest(token));
    if (!record || record.client_id !== clientId) return null;
    if (record.revoked || record.used_at !== null || record.expires_at <= seconds()) {
      for (const other of this.refreshTokens.values()) {
        if (other.family_id === record.family_id) other.revoked = true;
      }
      await this.persist();
      return null;
    }
    record.used_at = seconds();
    await this.persist();
    return { familyId: record.family_id, audience: record.audience };
  }

  private pruneExpired(): void {
    const now = seconds();
    for (const [key, record] of this.accessTokens) {
      if (record.expires_at <= now) this.accessTokens.delete(key);
    }
    for (const [key, record] of this.refreshTokens) {
      if (record.expires_at <= now) this.refreshTokens.delete(key);
    }
  }

  /** Make room by forgetting the oldest client that holds no live token. Registration is open, so the list must not fill up for good. */
  private evictIdleClient(): boolean {
    this.pruneExpired();
    const live = new Set<string>();
    for (const record of this.accessTokens.values()) live.add(record.client_id);
    for (const record of this.refreshTokens.values()) {
      if (!record.revoked && record.used_at === null) live.add(record.client_id);
    }
    for (const client of this.clients.values()) {
      if (!live.has(client.client_id)) {
        this.clients.delete(client.client_id);
        return true;
      }
    }
    return false;
  }

  private persist(): Promise<void> {
    const file = this.file;
    if (file === null) return Promise.resolve();
    this.writes = this.writes
      .then(() =>
        writeAtomically(file, {
          version: 1,
          clients: [...this.clients.values()],
          access_tokens: [...this.accessTokens.values()],
          refresh_tokens: [...this.refreshTokens.values()],
        }),
      )
      .catch((error: unknown) => {
        console.error(`Could not save ${file}; logins will not survive a restart:`, error);
      });
    return this.writes;
  }
}

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function supportedSubset<T extends string>(value: unknown, supported: readonly T[], field: string): T[] {
  if (value === undefined) return [...supported];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new RegistrationError(`${field} must be an array of strings`);
  }
  const subset = supported.filter((item) => value.includes(item));
  if (subset.length === 0) {
    throw new RegistrationError(`${field} must include at least one supported value`);
  }
  return subset;
}

/**
 * Redirect URIs are where authorization codes are sent, so they are checked
 * strictly: absolute, no fragment, no credentials, and HTTPS unless the host is
 * this machine.
 */
export function validateRedirectUris(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REDIRECT_URIS) {
    throw new RegistrationError(`redirect_uris must contain between 1 and ${MAX_REDIRECT_URIS} entries`);
  }
  const redirects: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length > 2048) {
      throw new RegistrationError('redirect_uri must be a string of at most 2048 characters');
    }
    let url: URL;
    try {
      url = new URL(item);
    } catch {
      throw new RegistrationError('redirect_uri must be an absolute URI without a fragment');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new RegistrationError('redirect_uri must use HTTPS or loopback HTTP');
    }
    if (item.includes('#') || url.hostname === '') {
      throw new RegistrationError('redirect_uri must be an absolute URI without a fragment');
    }
    if (url.username !== '' || url.password !== '') {
      throw new RegistrationError('redirect_uri must not contain user information');
    }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
    if (url.protocol === 'http:' && !loopback) {
      throw new RegistrationError('HTTP redirect_uri is allowed only for loopback hosts');
    }
    redirects.push(item);
  }
  if (new Set(redirects).size !== redirects.length) {
    throw new RegistrationError('redirect_uris must be unique');
  }
  return redirects;
}

async function writeAtomically(file: string, state: StateFile): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    // Owner-only where the platform honors it. The file holds no usable token, only digests.
    await writeFile(temporary, `${JSON.stringify(state, null, 1)}\n`, { encoding: 'utf8', mode: 0o600 });
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temporary, file);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= 20 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
