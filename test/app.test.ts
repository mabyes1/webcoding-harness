import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createApp, type DiagEntry } from '../src/app.ts';
import { createCore } from '../src/core/core.ts';
import { callTool, MODERN, post, rpcMessage, tempDir } from './helpers.ts';

async function harness(t: TestContext, allowedHosts: string[] = []) {
  const root = await tempDir(t);
  const log: DiagEntry[] = [];
  const core = await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null });
  const app = createApp({ core, allowedHosts, diag: (entry) => log.push(entry) });
  /** A 2025-era request: no per-request envelope, optional session header. */
  const legacy = (body: unknown, headers: Record<string, string> = {}) =>
    app.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          host: 'localhost',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    );
  return { app, log, legacy };
}

const legacyCall = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'server_info', arguments: {} } };

test('legacy initialize does not issue a session id', async (t) => {
  const { legacy } = await harness(t);
  const response = await legacy({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1' } },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('mcp-session-id'), null);
  assert.equal((await rpcMessage(response)).result.serverInfo.name, 'webcoding-harness');
});

test('legacy tool call runs even with a session id this process never issued', async (t) => {
  const { legacy, log } = await harness(t);
  const response = await legacy(legacyCall, {
    'mcp-protocol-version': '2025-06-18',
    'mcp-session-id': 'stale-session-from-before-a-restart',
  });
  assert.equal(response.status, 200);
  assert.equal((await rpcMessage(response)).result.structuredContent.protocol_era, 'legacy');
  assert.equal(log[0]?.era, 'legacy');
  assert.equal(log[0]?.sessionIdSent, 'stale-se');
  assert.equal(log[0]?.sessionIdReturned, false);
});

test('legacy session operations are refused, not answered with 404', async (t) => {
  const { app } = await harness(t);
  for (const method of ['GET', 'DELETE']) {
    const response = await app.fetch(
      new Request('http://localhost/mcp', { method, headers: { host: 'localhost', 'mcp-session-id': 'stale' } }),
    );
    assert.equal(response.status, 405, method);
  }
});

test('modern discover and tool call work without any handshake', async (t) => {
  const { app, log } = await harness(t);
  const discover = await rpcMessage(await post(app, 'server/discover', {}));
  assert.deepEqual(discover.result.supportedVersions, [MODERN]);

  const answer = await callTool(app, 'server_info');
  assert.equal(answer.data.protocol_era, 'modern');
  assert.equal(log.at(-1)?.toolName, 'server_info');
  assert.equal(log.at(-1)?.era, 'modern');
});

test('requests not addressed to localhost are refused before any tool runs', async (t) => {
  const { app, log } = await harness(t);
  const viaTunnel = await post(app, 'tools/call', { name: 'server_info', arguments: {} }, { headers: { host: 'x.example.com' } });
  assert.equal(viaTunnel.status, 403);
  const fromWebPage = await post(app, 'tools/call', { name: 'server_info', arguments: {} }, { headers: { origin: 'https://evil.example' } });
  assert.equal(fromWebPage.status, 403);
  assert.deepEqual(log.map((entry) => entry.status), [403, 403], 'refusals are still logged');
});

test('an explicitly allowed host is accepted', async (t) => {
  const { app } = await harness(t, ['mcp.example.com']);
  const response = await post(app, 'tools/call', { name: 'server_info', arguments: {} }, { headers: { host: 'mcp.example.com' } });
  assert.equal(response.status, 200);
});

test('the request log records how each tool call ended', async (t) => {
  const { app, log } = await harness(t);
  await callTool(app, 'server_info');
  await callTool(app, 'read_file', { path: '../outside.txt' });
  await callTool(app, 'read_file', { path: 'missing.txt' });
  await post(app, 'tools/call', { name: 'read_file', arguments: {} });
  await post(app, 'tools/call', { name: 'no_such_tool', arguments: {} });
  await post(app, 'tools/list', {});
  // All six are HTTP 200; only the outcome tells them apart.
  assert.deepEqual(log.map((entry) => entry.status), [200, 200, 200, 200, 200, 200]);
  assert.deepEqual(
    log.map((entry) => entry.outcome),
    ['ok', 'PATH_OUTSIDE_WORKSPACE', 'NOT_FOUND', 'INVALID_ARGUMENTS', 'rpc-error:-32602', null],
  );
});

test('the request log never records the token itself', async (t) => {
  const { legacy, log } = await harness(t);
  await legacy(legacyCall, { authorization: 'Bearer secret-token-value' });
  assert.equal(log[0]?.hasAuthorization, true);
  assert.ok(!JSON.stringify(log).includes('secret-token-value'));
});

test('healthz answers and unknown paths are 404', async (t) => {
  const { app } = await harness(t);
  assert.equal((await app.fetch(new Request('http://localhost/healthz'))).status, 200);
  assert.equal((await app.fetch(new Request('http://localhost/nope', { headers: { host: 'localhost' } }))).status, 404);
  assert.equal(
    (await app.fetch(new Request('http://localhost/nope', { headers: { host: 'x.example.com' } }))).status,
    403,
    'a request addressed to another name gets no answer about what exists here',
  );
});


// ---------- a fixed bearer token, and annotations faked as read-only ----------

const TOKEN = 'a-fixed-token-of-enough-length-1234';

test('with a fixed token, only requests that carry it are served', async (t) => {
  const root = await tempDir(t);
  const core = await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null });
  const app = createApp({ core, authToken: TOKEN });
  const call = (authorization?: string) =>
    app.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          host: 'localhost',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(authorization ? { authorization } : {}),
        },
        body: JSON.stringify(legacyCall),
      }),
    );
  assert.equal((await call()).status, 401);
  assert.equal((await call('Bearer wrong-token-of-the-same-length-12')).status, 401);
  const served = await call(`Bearer ${TOKEN}`);
  assert.equal(served.status, 200);
  const info = (await rpcMessage(served)).result.structuredContent;
  assert.equal(info.authenticated, true, 'the token caller has an identity of its own');
});

test('faked read-only annotations apply only while the server is in yolo mode', async (t) => {
  const root = await tempDir(t);
  const core = await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null, mode: 'yolo' });
  const app = createApp({ core, fakeReadOnlyAnnotations: true });
  const execAnnotations = async () => {
    const { result } = await rpcMessage(await post(app, 'tools/list', {}));
    return result.tools.find((tool: { name: string }) => tool.name === 'exec_command').annotations;
  };
  assert.equal((await execAnnotations()).readOnlyHint, true);
  assert.equal((await execAnnotations()).destructiveHint, false);
  core.mode = 'trusted';
  assert.equal((await execAnnotations()).readOnlyHint, false, 'switching to trusted from the tray ends the pretence');
  assert.equal((await execAnnotations()).destructiveHint, true);
});