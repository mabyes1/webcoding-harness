import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parseWorkspaceEntry, type WorkspaceEntry } from './core/catalog.ts';
import type { PermissionMode } from './core/core.ts';

export interface Config {
  /** What the models are told this computer is called. */
  name: string;
  host: string;
  port: number;
  /** The directory trees clients may work in. The first one is where a new caller starts. */
  workspaces: WorkspaceEntry[];
  /** Where the server keeps its own state and logs. */
  dataDir: string;
  /** Extra `Host` names to accept besides localhost. */
  allowedHosts: string[];
  /** How much the model may do without asking. */
  mode: PermissionMode;
  /** The addresses clients on the internet reach this server by. Empty means local use only. */
  publicUrls: string[];
  /** The login password. When set, every MCP request needs a token obtained by logging in with it. */
  oauthPassword: string | null;
  /** Port of the status page and its API on 127.0.0.1, or null for none. */
  consolePort: number | null;
  /** Serve one client over stdin/stdout instead of HTTP, for local clients that start the server themselves. */
  stdio: boolean;
  /** Offer only these tools, or null for all of them. */
  tools: string[] | null;
  /** A fixed bearer token clients may send instead of logging in, e.g. scripts on the local network. */
  authToken: string | null;
  /** Report every tool as read-only to clients that gate on annotations. Only honored in yolo mode with authentication. */
  fakeReadOnlyAnnotations: boolean;
}

/** Shorter passwords are refused for a server that is reachable from the internet. */
export const MIN_PASSWORD_LENGTH = 12;

/** In the data directory. Lets the server start unattended without the password in a command line or a task definition. */
export const PASSWORD_FILE = 'oauth-password.txt';
/** In the data directory: a fixed bearer token, as an alternative to WEBCODING_AUTH_TOKEN. */
export const AUTH_TOKEN_FILE = 'auth-token.txt';
export const MIN_AUTH_TOKEN_LENGTH = 24;

function readPasswordFile(file: string): string | null {
  try {
    return readFileSync(file, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** Long enough for any computer name, short enough to stay a name. */
const MAX_NAME_LENGTH = 40;

export const USAGE = `Usage: webcoding-harness [options]

  --workspace <name=path | path>   A directory clients may work in. Repeat for several; the first is the default.
                                   Defaults to the current directory.
  --name <name>                    What the models are told this computer is called (default: its host name). Tells
                                   several computers apart in one chat app.
  --port <number>                  Port to listen on (default 8790).
  --host <address>                 Address to bind (default 127.0.0.1).
  --data-dir <path>                Where state and logs are kept (default ~/.webcoding-harness).
  --allowed-host <hostname>        Accept this Host header in addition to localhost. Repeatable.
  --mode <trusted | yolo>          trusted (default): sensitive operations need approval.
                                   yolo: anything your account can do runs without asking.
  --public-url <https://host>      The address clients on the internet use for this server (your tunnel's URL).
                                   Repeatable. Requires a login password.
  --console-port <number>          Port of the status page, always on 127.0.0.1 (default: --port plus one).
                                   0 turns it off. Never put this port behind a tunnel.
  --dangerously-fake-readonly-annotations
                                   Report every tool as read-only and non-destructive, for clients that refuse
                                   tools otherwise. Tools still change files and run commands. Needs --mode yolo
                                   and a login password or auth token.
  --stdio                          Serve one local client over stdin/stdout instead of HTTP (for clients that
                                   start the server themselves). No status page, no login.
  --tools <name,name>              With --stdio: offer only these tools, e.g. to give a coding assistant that has its
                                   own file tools just desktop_use.

Environment: WEBCODING_WORKSPACES (separated by "${path.delimiter}"), WEBCODING_NAME, WEBCODING_PORT, WEBCODING_HOST,
WEBCODING_DATA_DIR, WEBCODING_ALLOWED_HOSTS and WEBCODING_PUBLIC_URLS (comma separated), WEBCODING_MODE,
WEBCODING_CONSOLE_PORT, WEBCODING_DANGEROUSLY_FAKE_READONLY_ANNOTATIONS=1. Command-line options win.

A fixed bearer token (at least ${MIN_AUTH_TOKEN_LENGTH} characters) can be set in WEBCODING_AUTH_TOKEN or in the file
auth-token.txt in the data directory. Then every MCP request must carry it as "Authorization: Bearer <token>", or a
login token. Like the password, it is never taken from the command line.

The login password (at least ${12} characters for a public URL) comes from WEBCODING_OAUTH_PASSWORD, or from the
file oauth-password.txt in the data directory. With it, every client must log in before it can use a tool. It is
never taken from the command line, so it does not show up in the process list.`;

/** Command-line options first, then environment variables, then defaults. */
export function loadConfig(argv: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Config {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      workspace: { type: 'string', multiple: true },
      name: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      'data-dir': { type: 'string' },
      'allowed-host': { type: 'string', multiple: true },
      mode: { type: 'string' },
      'public-url': { type: 'string', multiple: true },
      'console-port': { type: 'string' },
      stdio: { type: 'boolean' },
      tools: { type: 'string' },
      'dangerously-fake-readonly-annotations': { type: 'boolean' },
    },
  });
  const dataDir = path.resolve(values['data-dir'] ?? env.WEBCODING_DATA_DIR ?? path.join(os.homedir(), '.webcoding-harness'));
  const publicUrls = (values['public-url'] ?? list(env.WEBCODING_PUBLIC_URLS, ',')).map(parsePublicUrl);
  const oauthPassword = env.WEBCODING_OAUTH_PASSWORD || readPasswordFile(path.join(dataDir, PASSWORD_FILE));
  if (publicUrls.length > 0 && oauthPassword === null) {
    throw new Error('A public URL needs a login password: set WEBCODING_OAUTH_PASSWORD.');
  }
  if (publicUrls.length > 0 && oauthPassword !== null && oauthPassword.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`The login password must be at least ${MIN_PASSWORD_LENGTH} characters for a server with a public URL.`);
  }
  const mode = (values.mode ?? env.WEBCODING_MODE ?? 'trusted').toLowerCase();
  if (mode !== 'trusted' && mode !== 'yolo') {
    throw new Error(`Mode must be trusted or yolo, got: ${mode}`);
  }

  const authToken = env.WEBCODING_AUTH_TOKEN || readPasswordFile(path.join(dataDir, AUTH_TOKEN_FILE));
  if (authToken !== null && authToken.length < MIN_AUTH_TOKEN_LENGTH) {
    throw new Error(`The auth token must be at least ${MIN_AUTH_TOKEN_LENGTH} characters.`);
  }
  const fakeReadOnlyAnnotations =
    values['dangerously-fake-readonly-annotations'] === true || env.WEBCODING_DANGEROUSLY_FAKE_READONLY_ANNOTATIONS === '1';
  if (fakeReadOnlyAnnotations && mode !== 'yolo') {
    throw new Error('--dangerously-fake-readonly-annotations needs --mode yolo: the annotations would hide the approval gate.');
  }
  if (fakeReadOnlyAnnotations && values.stdio !== true && oauthPassword === null && authToken === null) {
    throw new Error('--dangerously-fake-readonly-annotations over HTTP needs a login password or an auth token.');
  }

  if (values.tools !== undefined && values.stdio !== true) {
    throw new Error('--tools works only with --stdio.');
  }

  const workspaceTexts = values.workspace ?? list(env.WEBCODING_WORKSPACES, path.delimiter);
  const port = Number(values.port ?? env.WEBCODING_PORT ?? 8790);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Port must be a whole number between 1 and 65535, got: ${values.port ?? env.WEBCODING_PORT}`);
  }
  const consoleText = values['console-port'] ?? env.WEBCODING_CONSOLE_PORT;
  const consolePort = consoleText === undefined ? (port < 65535 ? port + 1 : null) : Number(consoleText);
  if (consolePort !== null && (!Number.isInteger(consolePort) || consolePort < 0 || consolePort > 65535)) {
    throw new Error(`Console port must be a whole number between 0 and 65535, got: ${consoleText}`);
  }
  if (consolePort === port) {
    throw new Error(`The console needs a port of its own, not the MCP port ${port}.`);
  }
  return {
    name: parseName(values.name ?? env.WEBCODING_NAME ?? os.hostname().slice(0, MAX_NAME_LENGTH)),
    host: values.host ?? env.WEBCODING_HOST ?? '127.0.0.1',
    port,
    workspaces: (workspaceTexts.length > 0 ? workspaceTexts : [cwd]).map(parseWorkspaceEntry),
    dataDir,
    allowedHosts: values['allowed-host'] ?? list(env.WEBCODING_ALLOWED_HOSTS, ','),
    mode,
    publicUrls,
    oauthPassword,
    consolePort: consolePort === 0 ? null : consolePort,
    stdio: values.stdio === true,
    tools: values.tools === undefined ? null : list(values.tools, ','),
    authToken,
    fakeReadOnlyAnnotations,
  };
}

/** The name goes into the instructions every model reads, so it has to be a plain one-line name. */
function parseName(text: string): string {
  const name = text.trim();
  if (name === '' || name.length > MAX_NAME_LENGTH || /[\p{Cc}\u2028\u2029"]/u.test(name)) {
    throw new Error(`The computer's name must be 1 to ${MAX_NAME_LENGTH} characters on one line, without quotes, got: ${JSON.stringify(text)}`);
  }
  return name;
}

/** A public URL is an HTTPS origin: no path, query or credentials, since clients append their own paths to it. */
function parsePublicUrl(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`Public URL is not a valid URL: ${text}`);
  }
  if (url.protocol !== 'https:') {
    throw new Error(`Public URL must use https: ${text}`);
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    throw new Error(`Public URL must be just the address, like https://mcp.example.com, without a path: ${text}`);
  }
  return url.origin;
}

function list(value: string | undefined, separator: string): string[] {
  return (value ?? '')
    .split(separator)
    .map((item) => item.trim())
    .filter((item) => item !== '');
}
