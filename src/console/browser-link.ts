import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { BrowserHub, BrowserLink } from '../core/browser-hub.ts';
import type { BrowserPairings, Pairing } from './browser-pairing.ts';

export const BROWSER_PATH = '/api/browser/connect';

export interface BrowserLinkOptions {
  /** The console port; the `Host` of an upgrade must name it. */
  port: number;
  hub: BrowserHub;
  pairings: BrowserPairings;
  /** What this computer is called. The extension looks for a connector with this name. */
  computer?: string | null;
  /**
   * How often the server writes to an idle connection. A browser stops an
   * extension's service worker after 30 s without activity, and a message on
   * its WebSocket counts as activity, so this keeps the extension awake.
   */
  keepaliveMs?: number;
  /** A connection the extension has not answered on for this long is dropped. */
  silenceLimitMs?: number;
}

const FIRST_MESSAGE_MS = 10_000;
/** Screenshots travel through here later. */
const MAX_MESSAGE_BYTES = 16 * 1_048_576;
/** Extension origins in Chrome and Edge: the scheme and a 32-letter id. */
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;

/**
 * The WebSocket the browser extension keeps open to the console port.
 *
 * The extension connects and either presents its pairing token (`hello`) or
 * asks to be paired (`pair`), which waits for the owner's answer on the status
 * page. Once accepted, the connection carries browser jobs from the hub and
 * their answers.
 *
 * Only extensions may connect. A web page can open a WebSocket to localhost
 * (WebSockets are not subject to CORS), but the browser always sends the
 * page's origin with it, and a page's origin is never `chrome-extension://`.
 */
export function createBrowserLink(options: BrowserLinkOptions) {
  const hosts = new Set([`127.0.0.1:${options.port}`, `localhost:${options.port}`, `[::1]:${options.port}`]);
  const computer = options.computer ?? null;
  const keepaliveMs = options.keepaliveMs ?? 20_000;
  const silenceLimitMs = options.silenceLimitMs ?? 60_000;
  const server = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  function serve(socket: WebSocket, origin: string): void {
    let link: BrowserLink | null = null;
    let greeted = false;
    let requestId: string | null = null;
    let lastHeard = Date.now();
    const send = (message: Record<string, unknown>) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
    };
    const close = (code: number, reason: string) => socket.close(code, reason.slice(0, 120));

    const accept = (pairing: Pairing, hello: Record<string, unknown>) => {
      link = {
        pairingId: pairing.id,
        name: pairing.name,
        browser: String(hello.browser ?? 'chrome').slice(0, 20),
        extensionVersion: String(hello.version ?? '').slice(0, 40),
        send,
        close: (reason) => close(4000, reason),
      };
      options.hub.attach(link);
    };

    const greeting = setTimeout(() => {
      if (!greeted) close(4400, 'expected hello or pair');
    }, FIRST_MESSAGE_MS);
    const keepalive = setInterval(() => {
      if (Date.now() - lastHeard > silenceLimitMs) {
        socket.terminate();
        return;
      }
      send({ type: 'ping' });
    }, keepaliveMs);

    socket.on('message', async (data, isBinary) => {
      lastHeard = Date.now();
      if (isBinary) return;
      let message: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(data.toString());
        if (typeof parsed !== 'object' || parsed === null) return;
        message = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      switch (message.type) {
        case 'hello': {
          if (greeted) return;
          greeted = true;
          const pairing = await options.pairings.verify(String(message.token ?? ''), origin);
          if (!pairing) {
            send({ type: 'unpaired' });
            close(4403, 'this browser is not paired');
            return;
          }
          accept(pairing, message);
          send({ type: 'welcome', pairing_id: pairing.id, name: pairing.name, computer });
          return;
        }
        case 'pair': {
          if (greeted) return;
          greeted = true;
          const request = options.pairings.request(String(message.name ?? ''), origin, (result) => {
            requestId = null;
            if (!result.approved) {
              send({ type: 'pair_denied' });
              close(4403, 'pairing was not allowed');
              return;
            }
            accept(result.pairing, message);
            send({ type: 'paired', token: result.token, pairing_id: result.pairing.id, name: result.pairing.name, computer });
          });
          if (!request) {
            send({ type: 'pair_busy' });
            close(4429, 'too many pairing requests are waiting');
            return;
          }
          requestId = request.id;
          send({ type: 'pair_pending', code: request.code, expires_in_s: 300 });
          return;
        }
        case 'result':
          if (link && typeof message.id === 'string') {
            const response = typeof message.response === 'object' && message.response !== null ? message.response : {};
            options.hub.answer(link, message.id, response as Record<string, unknown>);
          }
          return;
        default:
          // `pong` and anything newer than this server: hearing it is what matters.
          return;
      }
    });
    socket.on('close', () => {
      clearTimeout(greeting);
      clearInterval(keepalive);
      if (link) options.hub.detach(link);
      if (requestId) options.pairings.withdraw(requestId);
    });
    socket.on('error', () => undefined);
  }

  return {
    /** For the console server's `upgrade` event. */
    handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
      const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
      const host = (request.headers.host ?? '').toLowerCase();
      const origin = request.headers.origin ?? '';
      if (pathname !== BROWSER_PATH || !hosts.has(host) || !EXTENSION_ORIGIN.test(origin)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      server.handleUpgrade(request, socket, head, (connection) => serve(connection, origin));
    },
    close(): void {
      for (const client of server.clients) client.terminate();
      server.close();
    },
  };
}
