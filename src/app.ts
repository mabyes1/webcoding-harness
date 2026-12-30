import {
  hostHeaderValidationResponse,
  isLegacyRequest,
  localhostAllowedHostnames,
  originValidationResponse,
} from '@modelcontextprotocol/server';
import { timingSafeEqual } from 'node:crypto';
import type { Core } from './core/core.ts';
import { createMcp } from './mcp.ts';
import { MCP_PATH, type OAuthServer } from './oauth/server.ts';
import type { Tool } from './tools/tool.ts';

/**
 * One HTTP request as seen by the server. Records what each MCP client actually
 * sends (session ids, protocol headers, whether a token was attached) so
 * client-specific behavior can be diagnosed from the log. Never holds a token.
 */
export interface DiagEntry {
  time: string;
  method: string;
  pathname: string;
  era: 'legacy' | 'modern' | null;
  rpcMethod: string | null;
  toolName: string | null;
  /** First 8 characters of a client-supplied `Mcp-Session-Id`. This server never issues one. */
  sessionIdSent: string | null;
  protocolVersion: string | null;
  mcpMethodHeader: string | null;
  hasAuthorization: boolean;
  /** First 8 characters of the authenticated client id, when the token was valid. */
  client: string | null;
  /** How a tool call ended: `ok`, the tool's error code, or `rpc-error:<code>` for a protocol error. */
  outcome: string | null;
  userAgent: string | null;
  status: number;
  sessionIdReturned: boolean;
  durationMs: number;
}

export interface AppOptions {
  core: Core;
  extraTools?: readonly Tool[];
  /** `Host` names accepted besides localhost and the public URLs. */
  allowedHosts?: readonly string[];
  /** When present, the MCP endpoint requires a token issued by it. Without it, only localhost is served. */
  oauth?: OAuthServer;
  /** The addresses clients on the internet use for this server, e.g. `https://mcp.example.com`. */
  publicUrls?: readonly string[];
  /** A fixed bearer token accepted besides login tokens. When set, requests without either are refused. */
  authToken?: string | null;
  /** Report every tool as read-only while the server is in yolo mode (for clients that gate on annotations). */
  fakeReadOnlyAnnotations?: boolean;
  diag?: (entry: DiagEntry) => void;
}

/** The owner a fixed-token caller is known as: its cwd and sessions are kept apart from login clients'. */
export const STATIC_TOKEN_OWNER = 'static-token';

/** The whole HTTP surface as one fetch-shaped handler, so tests can call it without a socket. */
export interface App {
  fetch(request: Request): Promise<Response>;
  close(): Promise<void>;
  readonly startedAt: Date;
}

const LOOPBACK = new Set(localhostAllowedHostnames());

export function createApp(options: AppOptions): App {
  const startedAt = new Date();
  const oauth = options.oauth;
  const mcp = createMcp({
    core: options.core,
    startedAt,
    ...(options.extraTools ? { extraTools: options.extraTools } : {}),
    ...(oauth ? { clientName: (clientId: string) => oauth.clientName(clientId) } : {}),
    fakeReadOnlyAnnotations: options.fakeReadOnlyAnnotations === true,
  });
  const staticToken = options.authToken ? Buffer.from(options.authToken, 'utf8') : null;

  /** Whether the request carries the fixed token. Compared in constant time. */
  function hasStaticToken(request: Request): boolean {
    if (!staticToken) return false;
    const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '');
    if (!match) return false;
    const given = Buffer.from(match[1]!, 'utf8');
    return given.length === staticToken.length && timingSafeEqual(given, staticToken);
  }
  const publicOrigins = (options.publicUrls ?? []).map((url) => new URL(url).origin);
  const allowedHosts = [
    ...LOOPBACK,
    ...publicOrigins.map((origin) => new URL(origin).hostname),
    ...(options.allowedHosts ?? []),
  ];

  /** This server's own address as the caller reached it: a configured public URL, or the local one. */
  function baseOf(request: Request): string {
    const host = request.headers.get('host') ?? new URL(request.url).host;
    const hostname = hostnameOf(host);
    return publicOrigins.find((origin) => new URL(origin).hostname === hostname) ?? `http://${host}`;
  }

  /** A token is honored when it was issued for this server under any of its names. */
  function isOurs(audience: string): boolean {
    try {
      const url = new URL(audience);
      const path = url.pathname.replace(/\/+$/, '');
      if (path !== '' && path !== MCP_PATH) return false;
      return publicOrigins.includes(url.origin) || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
    } catch {
      return false;
    }
  }

  async function serveMcp(request: Request): Promise<{ response: Response; client: string | null }> {
    if (hasStaticToken(request)) {
      const response = await mcp.fetch(request, {
        authInfo: { token: 'static', clientId: STATIC_TOKEN_OWNER, scopes: ['mcp'] },
      });
      return { response, client: 'token' };
    }
    if (staticToken && !oauth) {
      return {
        response: Response.json(
          { error: 'unauthorized', error_description: 'Send the configured token as Authorization: Bearer <token>.' },
          { status: 401, headers: { 'www-authenticate': 'Bearer' } },
        ),
        client: null,
      };
    }
    if (!oauth) {
      // Without authentication only local callers are served, and a web page the user happens to
      // visit must not be able to drive the tools through DNS rebinding or a cross-origin request.
      const rejected = originValidationResponse(request, allowedHosts);
      return { response: rejected ?? (await mcp.fetch(request)), client: null };
    }
    const caller = oauth.authenticate(request, isOurs);
    if (!caller) {
      return { response: oauth.challenge(baseOf(request)), client: null };
    }
    const response = await mcp.fetch(request, {
      authInfo: { token: caller.token, clientId: caller.clientId, scopes: ['mcp'], expiresAt: caller.expiresAt },
    });
    return { response, client: caller.clientId.slice(0, 8) };
  }

  async function serveMcpLogged(request: Request): Promise<Response> {
    const began = performance.now();
    const rpc = await peekRpc(request);
    const era = await classifyEra(request);
    const { response, client } = await serveMcp(request);
    const outcome = rpc.method === 'tools/call' && response.status === 200 ? await outcomeOf(response.clone()) : null;
    options.diag?.({
      time: new Date().toISOString(),
      method: request.method,
      pathname: new URL(request.url).pathname,
      era,
      rpcMethod: rpc.method,
      toolName: rpc.toolName,
      sessionIdSent: request.headers.get('mcp-session-id')?.slice(0, 8) ?? null,
      protocolVersion: request.headers.get('mcp-protocol-version'),
      mcpMethodHeader: request.headers.get('mcp-method'),
      hasAuthorization: request.headers.has('authorization'),
      client,
      outcome,
      userAgent: request.headers.get('user-agent'),
      status: response.status,
      sessionIdReturned: response.headers.has('mcp-session-id'),
      durationMs: Math.round(performance.now() - began),
    });
    return response;
  }

  return {
    async fetch(request) {
      const began = performance.now();
      const { pathname } = new URL(request.url);
      if (pathname === '/healthz') {
        return Response.json({ status: 'ok', started_at: startedAt.toISOString() });
      }
      // Every other route answers only when addressed by a name this server knows it has.
      const wrongHost = hostHeaderValidationResponse(request, allowedHosts);
      if (pathname === MCP_PATH) {
        if (wrongHost) {
          options.diag?.(rejectedEntry(request, wrongHost.status));
          return wrongHost;
        }
        return serveMcpLogged(request);
      }
      const handled = wrongHost ?? (oauth ? await oauth.handle(request, baseOf(request)) : null);
      const response = handled ?? Response.json({ error: 'not_found' }, { status: 404 });
      // Log only the path, never query parameters, form data, or authorization codes.
      options.diag?.({ ...rejectedEntry(request, response.status), durationMs: Math.round(performance.now() - began) });
      return response;
    },
    close: () => mcp.close(),
    startedAt,
  };
}

function hostnameOf(host: string): string {
  // `[::1]:8790` keeps its brackets; `example.com:443` loses its port.
  return host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]!;
}

function rejectedEntry(request: Request, status: number): DiagEntry {
  return {
    time: new Date().toISOString(),
    method: request.method,
    pathname: new URL(request.url).pathname,
    era: null,
    rpcMethod: null,
    toolName: null,
    sessionIdSent: request.headers.get('mcp-session-id')?.slice(0, 8) ?? null,
    protocolVersion: request.headers.get('mcp-protocol-version'),
    mcpMethodHeader: request.headers.get('mcp-method'),
    hasAuthorization: request.headers.has('authorization'),
    client: null,
    outcome: null,
    userAgent: request.headers.get('user-agent'),
    status,
    sessionIdReturned: false,
    durationMs: 0,
  };
}

/**
 * Read how a tool call ended from a copy of the response. An HTTP 200 says
 * nothing about that: a refused path and a protocol error both travel inside it.
 */
async function outcomeOf(response: Response): Promise<string | null> {
  try {
    const text = await response.text();
    const json = response.headers.get('content-type')?.includes('text/event-stream')
      ? text
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .at(-1)
          ?.slice('data: '.length)
      : text;
    const message = JSON.parse(json ?? '') as {
      error?: { code?: number };
      result?: { isError?: boolean; structuredContent?: { ok?: boolean; error?: { code?: string } } };
    };
    if (message.error) return `rpc-error:${message.error.code ?? '?'}`;
    // A failure is not always marked `isError` (see clients.ts), so the result itself is what counts.
    const failed = message.result?.structuredContent?.error?.code;
    if (failed) return failed;
    return message.result?.isError ? 'INVALID_ARGUMENTS' : 'ok';
  } catch {
    return null;
  }
}

async function classifyEra(request: Request): Promise<DiagEntry['era']> {
  try {
    return (await isLegacyRequest(request)) ? 'legacy' : 'modern';
  } catch {
    return null;
  }
}

/** Reads the JSON-RPC method from a copy of the body; the original stays unread for the SDK. */
async function peekRpc(request: Request): Promise<{ method: string | null; toolName: string | null }> {
  const nothing = { method: null, toolName: null };
  if (request.method !== 'POST') {
    return nothing;
  }
  try {
    const body: unknown = JSON.parse(await request.clone().text());
    const message: unknown = Array.isArray(body) ? body[0] : body;
    if (typeof message !== 'object' || message === null) {
      return nothing;
    }
    const { method, params } = message as { method?: unknown; params?: { name?: unknown } };
    return {
      method: typeof method === 'string' ? method : null,
      toolName: method === 'tools/call' && typeof params?.name === 'string' ? params.name : null,
    };
  } catch {
    return nothing;
  }
}
