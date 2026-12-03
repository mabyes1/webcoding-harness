import type { BrowserInfo } from '../core/browser-hub.ts';
import type { Core } from '../core/core.ts';
import type { HelpRequest } from '../core/human-help.ts';
import type { AdminBridge } from '../platform/windows-admin.ts';
import type { BrowserPairings, Pairing, PairingRequest } from './browser-pairing.ts';
import { SERVER_NAME, SERVER_VERSION } from '../version.ts';
import { consolePage } from './page.ts';

export interface ConsoleOptions {
  core: Core;
  startedAt: Date;
  /** The console's own port. Requests must name it in their `Host`. */
  port: number;
  /** The MCP endpoint on this machine. */
  mcpUrl: string;
  /** The MCP endpoints clients on the internet use. */
  publicMcpUrls: readonly string[];
  /** Whether clients have to log in. */
  login: boolean;
  /** Called when the owner asks the server to stop, e.g. from the tray icon. */
  onShutdown?: () => void;
  /** The browser extensions allowed to take browser jobs, when the server supports them. */
  pairings?: BrowserPairings;
  /** Admin YOLO, on Windows. */
  admin?: AdminBridge;
}

const CONSOLE_CALLER = { id: null, name: 'console', platform: 'local' } as const;

export interface ConsoleStatus {
  name: string;
  version: string;
  started_at: string;
  pid: number;
  mode: string;
  login: boolean;
  mcp_url: string;
  public_mcp_urls: readonly string[];
  workspaces: { name: string; path: string }[];
  running_commands: number;
  /** Small steps the models asked the owner to do, waiting for an answer. */
  human_help: HelpRequest[];
  /** Admin YOLO as last known: installed, and open until when. */
  admin?: { installed: boolean; open: boolean; expires_at: string | null; locked_until: string | null } | null;
  browsers?: {
    connected: BrowserInfo[];
    paired: Pairing[];
    /** Extensions asking to be paired, waiting for the owner. */
    pending: PairingRequest[];
  };
}

/** The most activity events one answer carries. */
const ACTIVITY_PAGE_LIMIT = 500;

/**
 * The owner's view of the server: its status and what the models did.
 *
 * It listens on its own port on 127.0.0.1, separate from the MCP port. A
 * tunnel forwards the MCP port to the internet, and a request that arrives
 * through it looks local, with a `Host` the sender chose; a separate port is
 * the only thing that reliably keeps this view off the internet. The `Host`
 * check here stops a web page from reaching it through DNS rebinding.
 */
export function createConsole(options: ConsoleOptions): { fetch(request: Request): Promise<Response> } {
  const hosts = new Set([`127.0.0.1:${options.port}`, `localhost:${options.port}`, `[::1]:${options.port}`]);

  function status(): ConsoleStatus {
    return {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      started_at: options.startedAt.toISOString(),
      pid: process.pid,
      mode: options.core.mode,
      login: options.login,
      mcp_url: options.mcpUrl,
      public_mcp_urls: options.publicMcpUrls,
      workspaces: options.core.catalog.entries.map(({ name, path }) => ({ name, path })),
      running_commands: options.core.exec.activeCount,
      human_help: options.core.help.pending(),
      ...(options.admin ? { admin: options.admin.cachedState() } : {}),
      ...(options.pairings
        ? {
            browsers: {
              connected: options.core.browsers.list(),
              paired: options.pairings.list(),
              pending: options.pairings.pending(),
            },
          }
        : {}),
    };
  }

  /** The owner's own changes go in the activity record next to what the models did. */
  function record(tool: string, args: Record<string, unknown>, text: string): void {
    options.core.activity.start(tool, CONSOLE_CALLER, args).finish({ ok: true, text });
  }

  /** Changes the owner makes: the mode, or stopping the server. */
  async function command(pathname: string, request: Request): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await request.json();
      body = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    } catch {
      return json({ error: 'invalid_json' }, 400);
    }
    switch (pathname) {
      case '/api/mode': {
        const mode = body.mode;
        if (mode !== 'trusted' && mode !== 'yolo') return json({ error: 'mode must be trusted or yolo' }, 400);
        const previous = options.core.mode;
        options.core.mode = mode;
        record('set_mode', { mode, previous }, `Mode changed from ${previous} to ${mode}.`);
        return json(status());
      }
      case '/api/browser/pairing': {
        if (!options.pairings) return json({ error: 'not_supported' }, 501);
        const request = options.pairings.pending().find((open) => open.id === body.id);
        if (!request) return json({ error: 'This request is gone: it expired, or the browser stopped asking.' }, 404);
        if (body.approve === true) {
          await options.pairings.approve(request.id);
          record('pair_browser', { name: request.name, origin: request.origin }, `Allowed ${request.name} to take browser jobs.`);
        } else {
          options.pairings.deny(request.id);
          record('pair_browser', { name: request.name, origin: request.origin, refused: true }, `Refused ${request.name}.`);
        }
        return json(status());
      }
      case '/api/browser/unpair': {
        if (!options.pairings) return json({ error: 'not_supported' }, 501);
        const pairing = options.pairings.list().find((paired) => paired.id === body.id);
        if (!pairing || !(await options.pairings.remove(pairing.id))) return json({ error: 'not_found' }, 404);
        options.core.browsers.disconnect(pairing.id, 'the pairing was removed');
        record('unpair_browser', { name: pairing.name, origin: pairing.origin }, `Removed ${pairing.name}.`);
        return json(status());
      }
      case '/api/human-help': {
        const outcome = body.outcome;
        if (typeof body.id !== 'string' || (outcome !== 'done' && outcome !== 'skip')) {
          return json({ error: 'id and outcome (done or skip) are required' }, 400);
        }
        const answer = typeof body.answer === 'string' ? body.answer.slice(0, 8000) : '';
        if (!options.core.help.answer(body.id, outcome, answer, body.via === 'desktop' ? 'desktop' : 'web')) {
          return json({ error: 'This request is gone: it was answered, timed out, or the assistant stopped waiting.' }, 404);
        }
        return json(status());
      }
      case '/api/admin/code': {
        // The owner approves a model's request for Admin YOLO by entering their authenticator code here
        // (the tray's window or the status page). The code goes to the helper; the model never sees it.
        if (!options.admin) return json({ error: 'not_supported' }, 501);
        const question = options.core.help.pending().find((item) => item.id === body.id && item.kind === 'admin_code');
        if (!question) return json({ error: 'gone', message: 'This request is over: it was answered, timed out, or the assistant stopped waiting.' }, 404);
        if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code)) {
          return json({ error: 'ADMIN_CODE_WRONG', message: 'The code has 6 digits.' }, 400);
        }
        const via = body.via === 'desktop' ? 'desktop' : 'web';
        try {
          const state = await options.admin.open(body.code, question.minutes ?? 30, question.request);
          options.core.help.answer(question.id, 'done', '', via);
          record('admin_mode', { action: 'open', minutes: question.minutes ?? 30, via }, `Opened Admin YOLO with a code entered on the ${via === 'desktop' ? 'desktop' : 'status page'}.`);
          return json({ ok: true, state });
        } catch (error) {
          const code = (error as { code?: string }).code ?? 'ADMIN_FAILED';
          if (code === 'ADMIN_LOCKED') {
            options.core.help.answer(question.id, 'skip', 'ADMIN_LOCKED', via);
            return json({ error: code, message: (error as Error).message }, 423);
          }
          // A wrong or used code: the window stays open for another try, with the full time again.
          options.core.help.touch(question.id);
          return json({ error: code, message: (error as Error).message }, code === 'ADMIN_CODE_WRONG' ? 400 : 502);
        }
      }
      case '/api/human-help/typing':
        if (typeof body.id !== 'string' || !options.core.help.touch(body.id)) return json({ error: 'not_found' }, 404);
        return json({ ok: true });
      case '/api/admin/close': {
        if (!options.admin) return json({ error: 'not_supported' }, 501);
        try {
          await options.admin.close();
        } catch (error) {
          return json({ error: (error as Error).message }, 502);
        }
        record('admin_mode', { action: 'close' }, 'Closed Admin YOLO.');
        return json(status());
      }
      case '/api/shutdown':
        if (!options.onShutdown) return json({ error: 'not_supported' }, 501);
        // Answer first; the server then stops the way it does on Ctrl+C.
        setTimeout(options.onShutdown, 50);
        return json({ stopping: true }, 202);
      default:
        return json({ error: 'not_found' }, 404);
    }
  }

  return {
    async fetch(request) {
      const host = request.headers.get('host')?.toLowerCase() ?? '';
      if (!hosts.has(host)) {
        return new Response(`This console answers only at http://127.0.0.1:${options.port}/\n`, { status: 403 });
      }
      const url = new URL(request.url);
      if (request.method === 'POST') {
        const refused = refuseCrossSite(request, host);
        if (refused) return refused;
        return command(url.pathname, request);
      }
      if (request.method !== 'GET') {
        return json({ error: 'method_not_allowed' }, 405);
      }
      switch (url.pathname) {
        case '/':
          return new Response(consolePage(), {
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store',
              // Everything the page needs is inline or from this origin. Only the page itself and
              // the browser extension's side panel may show it in a frame.
              'content-security-policy':
                "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self' chrome-extension:",
              'x-content-type-options': 'nosniff',
              'referrer-policy': 'no-referrer',
            },
          });
        case '/api/status':
          // The tray icon polls this; while it does, human_help_me questions also open a window on the desktop.
          if (request.headers.get('x-webcoding-tray') === '1') options.core.help.desktopSeenAt = Date.now();
          return json(status());
        case '/api/activity': {
          const since = wholeNumber(url.searchParams.get('since')) ?? 0;
          const limit = Math.min(wholeNumber(url.searchParams.get('limit')) ?? ACTIVITY_PAGE_LIMIT, ACTIVITY_PAGE_LIMIT);
          return json({ started_at: options.startedAt.toISOString(), ...options.core.activity.since(since, limit) });
        }
        default:
          return json({ error: 'not_found' }, 404);
      }
    },
  };
}

/**
 * A change must come from this machine's own programs or from the console page
 * itself, never from another web page the owner has open. A page elsewhere can
 * send a JSON body here only after a preflight this server never answers, and a
 * browser names the page's origin on what it sends.
 */
function refuseCrossSite(request: Request, host: string): Response | null {
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    return json({ error: 'content-type must be application/json' }, 415);
  }
  const origin = request.headers.get('origin');
  if (origin !== null && origin.toLowerCase() !== `http://${host}`) {
    return json({ error: 'cross_origin' }, 403);
  }
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin' && site !== 'none') {
    return json({ error: 'cross_site' }, 403);
  }
  return null;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

function wholeNumber(text: string | null): number | null {
  if (text === null || !/^\d+$/.test(text)) return null;
  return Number(text);
}
