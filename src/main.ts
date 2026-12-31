import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createApp, type DiagEntry } from './app.ts';
import { loadConfig, USAGE } from './config.ts';
import { RotatingLog } from './log-file.ts';
import { createBrowserLink } from './console/browser-link.ts';
import { BrowserPairings } from './console/browser-pairing.ts';
import { createConsole } from './console/server.ts';
import { createCore } from './core/core.ts';
import { Desktop } from './core/desktop.ts';
import { createServerFactory } from './mcp.ts';
import { OAuthServer } from './oauth/server.ts';
import { OAuthStore } from './oauth/store.ts';
import { AdminBridge } from './platform/windows-admin.ts';
import { windowsDialogApproval } from './platform/windows-approval.ts';
import { WindowsDesktopDriver } from './platform/windows-desktop.ts';
import { adminTools } from './tools/admin.ts';
import { desktopTools } from './tools/desktop-use.ts';

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}

const config = loadConfig(process.argv.slice(2), process.env, process.cwd());
// Commands started for a client inherit this process's environment; the login password must not be in it.
delete process.env.WEBCODING_OAUTH_PASSWORD;
delete process.env.WEBCODING_AUTH_TOKEN;
const logFile = path.join(config.dataDir, 'logs', 'requests.jsonl');
mkdirSync(path.dirname(logFile), { recursive: true });
// One line per MCP or OAuth request; kept to about 20 MB (the file and one older one).
const requestLog = new RotatingLog(logFile);

// Admin YOLO (Windows): tools to open it with an authenticator code and run commands as administrator.
const admin = process.platform === 'win32' ? new AdminBridge() : null;
// Other apps' windows (Windows). The helper program is built and started on first use.
const desktop = process.platform === 'win32' ? new Desktop(new WindowsDesktopDriver(path.join(config.dataDir, 'bin'))) : null;
const core = await createCore({
  computer: config.name,
  admin,
  workspaces: config.workspaces,
  stateFile: path.join(config.dataDir, 'owner-state.json'),
  mode: config.mode,
  // The server runs in the signed-in user's session, so on Windows it can ask with a dialog.
  approval: process.platform === 'win32' ? windowsDialogApproval() : null,
  activityDir: path.join(config.dataDir, 'activity'),
});
// Fail at startup, not on the first tool call, when the default workspace is wrong.
await core.catalog.open(core.catalog.initial);

// Admin YOLO is closed at every start, so a restart never leaves it open.
const extraTools = [...desktopTools(desktop), ...adminTools(admin).filter(() => admin !== null)];
const offersAdmin = config.tools === null || config.tools.some((name) => adminTools(admin).some((tool) => tool.name === name));
if (admin && offersAdmin && (await admin.installed())) {
  admin.close().catch((error: unknown) => console.error('could not close Admin YOLO at startup:', (error as Error).message));
}

if (config.stdio) {
  // stdout carries the protocol; anything else this process prints goes to stderr.
  console.log = console.error;
  console.info = console.error;
  const connection = serveStdio(createServerFactory({ core, startedAt: new Date(), fakeReadOnlyAnnotations: config.fakeReadOnlyAnnotations, extraTools, onlyTools: config.tools }), {
    onerror: (error) => console.error('stdio error:', error),
  });
  await new Promise<void>((resolve) => process.stdin.once('end', resolve));
  await connection.close().catch(() => undefined);
  desktop?.close();
  await core.exec.close();
  await core.activity.flush();
  process.exit(0);
}

function diag(entry: DiagEntry): void {
  requestLog.append(JSON.stringify(entry));
  const call = entry.toolName ? `${entry.rpcMethod} ${entry.toolName}` : (entry.rpcMethod ?? '-');
  const what = entry.outcome && entry.outcome !== 'ok' ? `${call} -> ${entry.outcome}` : call;
  const localTime = new Date(entry.time).toLocaleTimeString('en-GB');
  console.log(
    `${localTime} ${entry.status} ${entry.method} ${entry.pathname} ${entry.era ?? '?'} ${what}` +
      ` session=${entry.sessionIdSent ?? '-'} auth=${entry.client ?? (entry.hasAuthorization ? 'rejected' : 'no')}` +
      ` version=${entry.protocolVersion ?? '-'} ${entry.durationMs}ms ua=${entry.userAgent ?? '-'}`,
  );
}

const oauth =
  config.oauthPassword === null
    ? undefined
    : new OAuthServer({
        store: await OAuthStore.open(path.join(config.dataDir, 'oauth-state.json')),
        password: config.oauthPassword,
      });

const app = createApp({
  extraTools,
  core,
  allowedHosts: config.allowedHosts,
  publicUrls: config.publicUrls,
  authToken: config.authToken,
  fakeReadOnlyAnnotations: config.fakeReadOnlyAnnotations,
  ...(oauth ? { oauth } : {}),
  diag,
});
const handle = toNodeHandler(app, { onerror: (error) => console.error('adapter error:', error) });
const server = createServer((req, res) => void handle(req, res));
// Keep idle sockets open longer than upstream reverse proxies (e.g. Tailscale Funnel / Go ReverseProxy 90s idle timeout)
// so POST /mcp requests do not hit a half-closed socket after Node's 5s default.
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;

// The status page has a port of its own on 127.0.0.1, so a tunnel to the MCP port never exposes it.
// The browser extension connects there too.
const pairings = await BrowserPairings.open(path.join(config.dataDir, 'browser-pairings.json'));
const browserLink =
  config.consolePort === null ? null : createBrowserLink({ port: config.consolePort, hub: core.browsers, pairings, computer: core.computer });
const consoleServer =
  config.consolePort === null
    ? null
    : createServer(
        toNodeHandler(
          createConsole({
            core,
            startedAt: app.startedAt,
            port: config.consolePort,
            mcpUrl: `http://127.0.0.1:${config.port}/mcp`,
            publicMcpUrls: config.publicUrls.map((url) => `${url}/mcp`),
            login: oauth !== undefined,
            onShutdown: () => shutdown(),
            pairings,
            ...(admin ? { admin } : {}),
          }),
          { onerror: (error) => console.error('console error:', error) },
        ),
      );
consoleServer?.on('upgrade', (request, socket, head) => browserLink!.handleUpgrade(request, socket, head));
consoleServer?.on('error', (error) => console.error(`status page not available: ${error.message}`));
consoleServer?.listen(config.consolePort!, '127.0.0.1', () => {
  // human_help_me asks there; without a status page the model is told to ask in its reply.
  core.help.reachable = true;
  console.log(`status page: http://127.0.0.1:${config.consolePort}/`);
});

server.listen(config.port, config.host, () => {
  console.log(`webcoding-harness listening on http://${config.host}:${config.port}/mcp`);
  for (const workspace of core.catalog.entries) {
    console.log(`workspace ${workspace.name}: ${workspace.path}`);
  }
  console.log(`request log: ${logFile}`);
  console.log(`mode: ${config.mode}`);
  if (oauth) {
    console.log('Login required: clients must authorize with the server password before using any tool.');
    for (const url of config.publicUrls) {
      console.log(`public address: ${url}/mcp`);
    }
    if (config.publicUrls.length === 0) {
      console.log('No public URL is configured: only requests addressed to localhost are accepted.');
    }
  } else {
    console.log('No authentication is configured: only requests addressed to localhost are accepted.');
    console.log('Do not put this port behind a tunnel or a proxy; anyone who reaches it can use every tool.');
  }
});

let stopping = false;
function shutdown(): void {
  if (stopping) return;
  stopping = true;
  server.close();
  browserLink?.close();
  consoleServer?.close();
  desktop?.close();
  // Stop running commands first, so nothing started through this server outlives it unattended.
  void core.exec
    .close()
    .then(() => app.close())
    .then(() => core.activity.flush())
    .finally(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
