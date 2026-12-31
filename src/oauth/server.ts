import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { errorPage, languageOf, loginPage, say, type LoginPageFields } from './pages.ts';
import { GRANT_TYPES, OAuthStore, RegistrationError, RESPONSE_TYPES, TOKEN_AUTH_METHODS, type TokenAuthMethod } from './store.ts';

const CODE_TTL_SECONDS = 300;
const MAX_PENDING_CODES = 256;
const MAX_BODY_BYTES = 8192;
export const MCP_PATH = '/mcp';

export interface OAuthOptions {
  store: OAuthStore;
  /** What the person who runs the server types on the login page. */
  password: string;
  accessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
}

export interface Authenticated {
  clientId: string;
  token: string;
  expiresAt: number;
}

interface PendingCode {
  code_challenge: string;
  client_id: string;
  redirect_uri: string;
  resource: string;
  expires_at: number;
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest();
const nowSeconds = () => Math.floor(Date.now() / 1000);

/** The two names a client may use for this server: its base URL and its MCP endpoint. */
function resourcesOf(base: string): string[] {
  return [base, `${base}${MCP_PATH}`];
}

/** Counts events per key in a moving window. One process, in memory. */
class RateLimiter {
  private readonly events = new Map<string, number[]>();

  allow(key: string, limit: number, windowMs = 60_000): boolean {
    const now = Date.now();
    const recent = (this.events.get(key) ?? []).filter((time) => now - time < windowMs);
    if (recent.length >= limit) {
      this.events.set(key, recent);
      return false;
    }
    recent.push(now);
    this.events.set(key, recent);
    return true;
  }
}

/**
 * Checks the login password and slows down guessing.
 *
 * Behind a tunnel every request seems to come from the same address, so the
 * limit is global: after five wrong attempts in a row the login is locked,
 * for 30 seconds at first and twice as long each time, up to 15 minutes.
 */
class PasswordGate {
  private readonly salt = randomBytes(16);
  private readonly hash: Buffer;
  private failures = 0;
  private lockedUntil = 0;

  constructor(password: string) {
    this.hash = scryptSync(password, this.salt, 32);
  }

  check(attempt: string): 'ok' | 'wrong' | 'locked' {
    if (Date.now() < this.lockedUntil) return 'locked';
    if (timingSafeEqual(scryptSync(attempt, this.salt, 32), this.hash)) {
      this.failures = 0;
      return 'ok';
    }
    this.failures += 1;
    if (this.failures >= 5) {
      this.lockedUntil = Date.now() + Math.min(15 * 60_000, 30_000 * 2 ** (this.failures - 5));
    }
    return 'wrong';
  }

  get secondsLocked(): number {
    return Math.max(0, Math.ceil((this.lockedUntil - Date.now()) / 1000));
  }
}

/**
 * A small OAuth 2.1 authorization server for exactly one resource: this MCP server.
 *
 * One person owns the machine and knows one password. A client (ChatGPT,
 * Claude, Gemini) registers itself, sends that person to the login page, and
 * receives a token once the password was typed. PKCE is mandatory, so a stolen
 * authorization code is useless without the client that asked for it.
 */
export class OAuthServer {
  private readonly store: OAuthStore;
  private readonly gate: PasswordGate;
  private readonly accessTtl: number;
  private readonly refreshTtl: number;
  private readonly pending = new Map<string, PendingCode>();
  private readonly limiter = new RateLimiter();

  constructor(options: OAuthOptions) {
    this.store = options.store;
    this.gate = new PasswordGate(options.password);
    this.accessTtl = options.accessTokenTtlSeconds ?? 24 * 60 * 60;
    this.refreshTtl = options.refreshTokenTtlSeconds ?? 365 * 24 * 60 * 60;
  }

  /**
   * Who is calling, according to the bearer token. `isOurs` says whether a
   * token's audience is one of this server's public names.
   */
  authenticate(request: Request, isOurs: (audience: string) => boolean): Authenticated | null {
    const header = request.headers.get('authorization') ?? '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    if (!match) return null;
    const verified = this.store.verifyAccessToken(match[1]!);
    if (!verified || !isOurs(verified.audience)) return null;
    return { clientId: verified.clientId, token: match[1]!, expiresAt: verified.expiresAt };
  }

  /** The name a client registered with, if it gave one. */
  clientName(clientId: string): string | undefined {
    return this.store.getClient(clientId)?.client_name;
  }

  /** The 401 that tells a client where to find out how to log in. */
  challenge(base: string): Response {
    return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Unauthorized' }, id: null }), {
      status: 401,
      headers: {
        'content-type': 'application/json',
        'www-authenticate': `Bearer realm="webcoding-harness", resource_metadata="${base}/.well-known/oauth-protected-resource"`,
        ...CORS,
      },
    });
  }

  /** Serve an OAuth route. Returns null for any other path. `base` is this server's public URL for this request. */
  async handle(request: Request, base: string): Promise<Response | null> {
    const { pathname } = new URL(request.url);
    const metadata = pathname.replace(/\/mcp$/, '');
    if (metadata === '/.well-known/oauth-protected-resource') {
      return request.method === 'OPTIONS' ? preflight() : json(this.resourceMetadata(base));
    }
    if (metadata === '/.well-known/oauth-authorization-server') {
      return request.method === 'OPTIONS' ? preflight() : json(this.serverMetadata(base));
    }
    if (pathname === '/oauth/authorize') {
      if (request.method === 'GET') return this.authorizeForm(request, base);
      if (request.method === 'POST') return this.authorizeSubmit(request, base);
      return json({ error: 'method_not_allowed' }, 405);
    }
    // Compatibility for clients that guess the token path instead of using discovery metadata.
    if (pathname === '/oauth/token' || pathname === '/mcp/oauth/token' || pathname === '/oauth/token/' || pathname === '/token') {
      if (request.method === 'OPTIONS') return preflight();
      return request.method === 'POST' ? this.token(request, base) : json({ error: 'method_not_allowed' }, 405);
    }
    if (pathname === '/oauth/register') {
      if (request.method === 'OPTIONS') return preflight();
      return request.method === 'POST' ? this.register(request) : json({ error: 'method_not_allowed' }, 405);
    }
    return null;
  }

  private resourceMetadata(base: string) {
    return {
      resource: `${base}${MCP_PATH}`,
      authorization_servers: [base],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp', 'offline_access'],
    };
  }

  private serverMetadata(base: string) {
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: RESPONSE_TYPES,
      grant_types_supported: GRANT_TYPES,
      scopes_supported: ['mcp', 'offline_access'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: TOKEN_AUTH_METHODS,
    };
  }

  // --- authorize --------------------------------------------------------------------------

  /** Check an authorization request. Returns the fields to carry through the form, or what is wrong with it. */
  private authorizeRequest(params: URLSearchParams, base: string): LoginPageFields | string {
    const clientId = params.get('client_id') ?? '';
    const client = this.store.getClient(clientId);
    if (!client) {
      return 'The application is not registered with this server (unknown client_id).';
    }
    // A client with a single registered address may leave it out.
    const redirectUri = params.get('redirect_uri') || (client.redirect_uris.length === 1 ? client.redirect_uris[0]! : '');
    if (!client.redirect_uris.includes(redirectUri)) {
      return 'The return address is not one the application registered (redirect_uri).';
    }
    const challenge = params.get('code_challenge') ?? '';
    if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return 'The application did not send a valid PKCE challenge (code_challenge with method S256).';
    }
    // `resource` names the server the token is for. Clients that omit it get this server's MCP endpoint.
    const resource = normalizeResource(params.get('resource') ?? '', base);
    if (resource === null) {
      return 'The request is for a different server (resource does not identify this MCP server).';
    }
    return {
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: params.get('state') ?? '',
      resource,
    };
  }

  private authorizeForm(request: Request, base: string): Response {
    const language = languageOf(request);
    if (!this.limiter.allow('authorize-get', 60)) {
      return html(errorPage('Too many requests. Wait a minute and try again.', language), 429);
    }
    const params = new URL(request.url).searchParams;
    if (params.get('response_type') !== 'code') {
      return html(errorPage("The application asked for an unsupported flow (response_type must be 'code').", language), 400);
    }
    const fields = this.authorizeRequest(params, base);
    if (typeof fields === 'string') {
      return html(errorPage(fields, language), 400);
    }
    const nonce = randomBytes(16).toString('base64');
    return html(loginPage(fields, this.store.getClient(fields.client_id)?.client_name, nonce, language), 200, nonce);
  }

  private async authorizeSubmit(request: Request, base: string): Promise<Response> {
    const language = languageOf(request);
    if (!this.limiter.allow('authorize-post', 20)) {
      return html(errorPage('Too many attempts. Wait a minute and try again.', language), 429);
    }
    const params = await formBody(request);
    if (params === null) {
      return html(errorPage('The login form was not submitted correctly.', language), 400);
    }
    const fields = this.authorizeRequest(params, base);
    if (typeof fields === 'string') {
      return html(errorPage(fields, language), 400);
    }
    const nonce = randomBytes(16).toString('base64');
    const again = (message: string, status: number) =>
      html(loginPage(fields, this.store.getClient(fields.client_id)?.client_name, nonce, language, message), status, nonce);

    const verdict = this.gate.check(params.get('password') ?? '');
    if (verdict === 'locked') {
      return again(say(language, 'Too many wrong passwords. Try again in {0} seconds.', this.gate.secondsLocked), 429);
    }
    if (verdict === 'wrong') {
      return again(say(language, 'Wrong password.'), 401);
    }

    const code = randomBytes(32).toString('base64url');
    this.rememberCode(code, {
      code_challenge: fields.code_challenge,
      client_id: fields.client_id,
      redirect_uri: fields.redirect_uri,
      resource: fields.resource,
      expires_at: nowSeconds() + CODE_TTL_SECONDS,
    });
    const location = new URL(fields.redirect_uri);
    location.searchParams.set('code', code);
    if (fields.state) location.searchParams.set('state', fields.state);
    return new Response(null, { status: 302, headers: { location: location.toString(), 'cache-control': 'no-store' } });
  }

  private rememberCode(code: string, data: PendingCode): void {
    const now = nowSeconds();
    for (const [key, pending] of this.pending) {
      if (pending.expires_at <= now) this.pending.delete(key);
    }
    while (this.pending.size >= MAX_PENDING_CODES) {
      this.pending.delete(this.pending.keys().next().value!);
    }
    this.pending.set(sha256(code).toString('hex'), data);
  }

  /** A code works once. Taking it removes it, whether or not the rest of the exchange succeeds. */
  private takeCode(code: string): PendingCode | null {
    const key = sha256(code).toString('hex');
    const data = this.pending.get(key);
    this.pending.delete(key);
    return data && data.expires_at > nowSeconds() ? data : null;
  }

  // --- token ------------------------------------------------------------------------------

  private async token(request: Request, base: string): Promise<Response> {
    if (!this.limiter.allow('token', 60)) {
      return json({ error: 'slow_down', error_description: 'Too many token requests.' }, 429, { 'retry-after': '10' });
    }
    const fail = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);
    const params = await formBody(request);
    if (params === null) {
      return fail('invalid_request', 'Content-Type must be application/x-www-form-urlencoded');
    }
    const grantType = params.get('grant_type') ?? '';
    let clientId = params.get('client_id') ?? '';
    let clientSecret = params.get('client_secret') ?? '';
    let presented: TokenAuthMethod = clientSecret ? 'client_secret_post' : 'none';
    const basic = /^Basic\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '');
    if (basic && (!clientId || !clientSecret)) {
      const decoded = Buffer.from(basic[1]!, 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      if (colon !== -1) {
        clientId ||= safeDecode(decoded.slice(0, colon));
        clientSecret ||= safeDecode(decoded.slice(colon + 1));
        presented = 'client_secret_basic';
      }
    }
    if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
      return fail('unsupported_grant_type', 'Only authorization_code and refresh_token are supported');
    }
    if (!this.store.getClient(clientId)) {
      return fail('invalid_client', 'Unknown client_id', 401);
    }
    if (!this.store.authenticates(clientId, clientSecret, presented)) {
      return fail('invalid_client', 'Client authentication failed', 401);
    }
    // When the client names a resource it must be this server; when it does not, the one from the login is used.
    const requested = params.get('resource');
    const resource = requested ? normalizeResource(requested, base) : undefined;
    if (resource === null) {
      return fail('invalid_target', 'resource does not identify this MCP server');
    }

    if (grantType === 'refresh_token') {
      const used = await this.store.consumeRefreshToken(params.get('refresh_token') ?? '', clientId);
      if (!used) {
        return fail('invalid_grant', 'Unknown, expired, or already-used refresh token');
      }
      return this.issue(clientId, resource ?? used.audience, used.familyId);
    }

    const verifier = params.get('code_verifier') ?? '';
    if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) {
      return fail('invalid_grant', 'Invalid code_verifier');
    }
    const code = this.takeCode(params.get('code') ?? '');
    if (!code) {
      return fail('invalid_grant', 'Unknown, expired, or already-used authorization code');
    }
    if (code.client_id !== clientId) {
      return fail('invalid_grant', 'client_id mismatch');
    }
    const redirectUri = params.get('redirect_uri');
    if (redirectUri && redirectUri !== code.redirect_uri) {
      return fail('invalid_grant', 'redirect_uri mismatch');
    }
    if (resource !== undefined && resource !== code.resource) {
      return fail('invalid_target', 'resource does not match the authorization request');
    }
    const expected = sha256(verifier).toString('base64url');
    if (expected.length !== code.code_challenge.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(code.code_challenge))) {
      return fail('invalid_grant', 'PKCE verification failed');
    }
    return this.issue(clientId, code.resource);
  }

  private async issue(clientId: string, audience: string, familyId?: string): Promise<Response> {
    const accessToken = await this.store.issueAccessToken(clientId, audience, this.accessTtl);
    const refresh = await this.store.issueRefreshToken(clientId, audience, this.refreshTtl, familyId);
    return json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.accessTtl,
      refresh_token: refresh.token,
      refresh_token_expires_in: refresh.expiresIn,
    });
  }

  // --- register ---------------------------------------------------------------------------

  private async register(request: Request): Promise<Response> {
    if (!this.limiter.allow('register', 30)) {
      return json({ error: 'slow_down', error_description: 'Too many registrations.' }, 429, { 'retry-after': '30' });
    }
    const fail = (description: string) => json({ error: 'invalid_client_metadata', error_description: description }, 400);
    if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      return fail('Content-Type must be application/json');
    }
    const text = await boundedText(request);
    if (text === null) return fail('Request body too large');
    let metadata: unknown;
    try {
      metadata = JSON.parse(text);
    } catch {
      return fail('Body must be valid JSON');
    }
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
      return fail('Metadata must be an object');
    }
    try {
      return json(await this.store.registerClient(metadata as Record<string, unknown>), 201);
    } catch (error) {
      if (error instanceof RegistrationError) return fail(error.message);
      throw error;
    }
  }
}

/**
 * The resource a request is about, in the one spelling this server uses, or
 * null when it names some other server. An empty value means "this server".
 */
function normalizeResource(resource: string, base: string): string | null {
  if (resource === '') return `${base}${MCP_PATH}`;
  const trimmed = resource.replace(/\/+$/, '');
  return resourcesOf(base).includes(trimmed) ? trimmed : null;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

async function boundedText(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) return null;
  const text = await request.text();
  return Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES ? null : text;
}

async function formBody(request: Request): Promise<URLSearchParams | null> {
  const type = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') return null;
  const text = await boundedText(request);
  return text === null ? null : new URLSearchParams(text);
}

/** Metadata, registration and the token endpoint carry no cookies, so any origin may call them. */
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};

function preflight(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache', ...CORS, ...headers },
  });
}

function html(body: string, status = 200, nonce?: string): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      // No `form-action`: browsers apply it to the redirect after the form, which would block the way back to the client.
      'content-security-policy':
        `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; ` +
        (nonce ? `style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'` : "style-src 'unsafe-inline'"),
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  });
}
