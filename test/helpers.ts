import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

export interface FileSpec {
  path: string;
  directory?: boolean;
  text?: string;
  base64?: string;
  /** `[text, count]`: the text repeated `count` times. */
  repeat?: [string, number];
}

/** A fresh directory that is removed when the test ends. */
export async function tempDir(t: TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wch-test-')));
  // On Windows a directory cannot be removed while a process that just exited still holds it; retry briefly.
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  return dir;
}

export async function makeTree(root: string, files: readonly FileSpec[]): Promise<void> {
  for (const spec of files) {
    const target = path.join(root, ...spec.path.split('/'));
    if (spec.directory) {
      await mkdir(target, { recursive: true });
      continue;
    }
    await mkdir(path.dirname(target), { recursive: true });
    const data =
      spec.text !== undefined
        ? Buffer.from(spec.text, 'utf8')
        : spec.base64 !== undefined
          ? Buffer.from(spec.base64, 'base64')
          : Buffer.from(spec.repeat![0].repeat(spec.repeat![1]), 'utf8');
    await writeFile(target, data);
  }
}

/** A directory link that needs no special privilege: a junction on Windows, a symlink elsewhere. */
export async function linkDirectory(target: string, link: string): Promise<void> {
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

export const MODERN = '2026-07-28';
const ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

export interface Fetcher {
  fetch(request: Request, options?: { authInfo?: { token: string; clientId: string; scopes: string[] } }): Promise<Response>;
}

export interface CallOptions {
  /** Authenticate the call as this owner. Only handlers that accept `authInfo` honor it. */
  owner?: string;
  headers?: Record<string, string>;
}

/** Send one request over the modern (2026-07-28) protocol and return the HTTP response. */
export function post(handler: Fetcher, method: string, params: object, options: CallOptions = {}): Promise<Response> {
  const name = (params as { name?: unknown }).name;
  return handler.fetch(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        host: 'localhost',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN,
        'mcp-method': method,
        ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
        ...options.headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: ENVELOPE } }),
    }),
    options.owner ? { authInfo: { token: 'test', clientId: options.owner, scopes: [] } } : undefined,
  );
}

/** The JSON-RPC message of a response, whether it arrived as JSON or as a single SSE event. */
export async function rpcMessage(response: Response): Promise<any> {
  const text = await response.text();
  const json = response.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .find((line) => line.startsWith('data: '))
        ?.slice('data: '.length)
    : text;
  assert.ok(json, `no JSON-RPC message in response (${response.status}): ${text}`);
  return JSON.parse(json);
}

export interface ToolAnswer {
  isError: boolean;
  text: string;
  data: any;
}

/** Call a tool and return what the model would see. Fails the test on a protocol-level error. */
export async function callTool(
  handler: Fetcher,
  name: string,
  args: object = {},
  options: CallOptions = {},
): Promise<ToolAnswer> {
  const message = await rpcMessage(await post(handler, 'tools/call', { name, arguments: args }, options));
  assert.equal(message.error, undefined, `protocol error from ${name}: ${JSON.stringify(message.error)}`);
  const result = message.result;
  return {
    isError: result.isError === true,
    text: (result.content ?? []).map((block: { text?: string }) => block.text ?? '').join(''),
    data: result.structuredContent,
  };
}
