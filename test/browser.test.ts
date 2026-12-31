import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { WebSocket } from 'ws';
import { BROWSER_PATH, createBrowserLink } from '../src/console/browser-link.ts';
import { BrowserPairings } from '../src/console/browser-pairing.ts';
import { createConsole } from '../src/console/server.ts';
import { BrowserHub } from '../src/core/browser-hub.ts';
import { createCore } from '../src/core/core.ts';
import { ToolFailure } from '../src/core/errors.ts';
import { tempDir } from './helpers.ts';

const EXTENSION = `chrome-extension://${'a'.repeat(32)}`;
const OTHER_EXTENSION = `chrome-extension://${'b'.repeat(32)}`;

/** A console server with the browser link on a free port, as main.ts sets it up. */
async function fixture(t: TestContext, linkOptions: { keepaliveMs?: number; silenceLimitMs?: number; computer?: string } = {}) {
  const root = await tempDir(t);
  const core = await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null });
  const pairingsFile = path.join(root, 'browser-pairings.json');
  const pairings = await BrowserPairings.open(pairingsFile);
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const link = createBrowserLink({ port, hub: core.browsers, pairings, ...linkOptions });
  const console = createConsole({ core, startedAt: new Date(), port, mcpUrl: '', publicMcpUrls: [], login: false, pairings });
  server.on('request', toNodeHandler(console));
  server.on('upgrade', (request, socket, head) => link.handleUpgrade(request, socket, head));
  t.after(() => {
    link.close();
    server.close();
  });
  const post = async (pathname: string, body: unknown) =>
    (
      await fetch(`http://127.0.0.1:${port}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    ).json() as Promise<any>;
  const status = async () => (await (await fetch(`http://127.0.0.1:${port}/api/status`)).json()) as any;
  return { core, pairings, pairingsFile, port, post, status };
}

/** An extension's end of the connection, with its messages queued for the test to read. */
async function extension(port: number, origin = EXTENSION) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${BROWSER_PATH}`, { origin });
  const inbox: any[] = [];
  const waiting: ((message: any) => void)[] = [];
  let closed: { code: number } | null = null;
  socket.on('message', (data) => {
    const message = JSON.parse(data.toString());
    const next = waiting.shift();
    if (next) next(message);
    else inbox.push(message);
  });
  const closing = new Promise<{ code: number }>((resolve) => socket.on('close', (code) => resolve((closed = { code }))));
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  return {
    socket,
    send: (message: unknown) => socket.send(JSON.stringify(message)),
    /** The next message other than a keepalive ping. */
    async next(): Promise<any> {
      for (;;) {
        const message = inbox.shift() ?? (await new Promise((resolve) => waiting.push(resolve)));
        if ((message as { type: string }).type !== 'ping') return message;
      }
    },
    closed: () => closing,
    isClosed: () => closed !== null,
  };
}

async function pairOne(fx: Awaited<ReturnType<typeof fixture>>, origin = EXTENSION) {
  const ext = await extension(fx.port, origin);
  ext.send({ type: 'pair', name: 'Chrome 158 on Windows', browser: 'chrome', version: '0.2.0' });
  const pending = await ext.next();
  const request = (await fx.status()).browsers.pending.find((open: { code: string }) => open.code === pending.code);
  await fx.post('/api/browser/pairing', { id: request.id, approve: true });
  const paired = await ext.next();
  return { ext, paired };
}

test('the extension is told what this computer is called, when it pairs and when it comes back', async (t) => {
  const fx = await fixture(t, { computer: 'laptop' });
  const { paired } = await pairOne(fx);
  assert.equal(paired.computer, 'laptop');
  const again = await extension(fx.port);
  again.send({ type: 'hello', token: paired.token, browser: 'chrome', version: '0.7.0' });
  assert.equal((await again.next()).computer, 'laptop');
});

test('a web page cannot connect as the extension', async (t) => {
  const { port } = await fixture(t);
  for (const origin of ['https://attacker.example', 'http://127.0.0.1:3000', 'chrome-extension://not-an-id', '']) {
    await assert.rejects(extension(port, origin), /Unexpected server response: 403/, origin || 'no origin');
  }
});

test('an extension pairs once the owner allows it, and can then take jobs', async (t) => {
  const fx = await fixture(t);
  const ext = await extension(fx.port);
  ext.send({ type: 'pair', name: 'Chrome 158 on Windows', browser: 'chrome', version: '0.2.0' });
  const pending = await ext.next();
  assert.equal(pending.type, 'pair_pending');
  assert.match(pending.code, /^\d{4}$/);

  const before = await fx.status();
  assert.equal(before.browsers.pending.length, 1);
  assert.equal(before.browsers.pending[0].code, pending.code, 'the owner sees the same code the extension shows');
  assert.equal(before.browsers.pending[0].origin, EXTENSION);
  await assert.rejects(fx.core.browsers.dispatch({ action: 'capabilities' }), { code: 'BROWSER_NOT_CONNECTED' });

  const after = await fx.post('/api/browser/pairing', { id: before.browsers.pending[0].id, approve: true });
  const paired = await ext.next();
  assert.equal(paired.type, 'paired');
  assert.match(paired.token, /^[\w-]{43}$/);
  assert.deepEqual(after.browsers.pending, []);
  assert.equal(after.browsers.paired[0].name, 'Chrome 158 on Windows');
  assert.equal(after.browsers.connected[0].browser, 'chrome');
  assert.equal(fx.core.activity.since(0).events.at(-1)!.tool, 'pair_browser', 'pairing is in the activity record');

  const answer = fx.core.browsers.dispatch({ action: 'capabilities' });
  const job = await ext.next();
  assert.equal(job.type, 'job');
  assert.deepEqual(job.request, { action: 'capabilities' });
  ext.send({ type: 'result', id: job.id, response: { ok: true, extension_version: '0.2.0' } });
  assert.deepEqual(await answer, { ok: true, extension_version: '0.2.0' });

  assert.ok(!(await readFile(fx.pairingsFile, 'utf8')).includes(paired.token), 'only a hash of the token is stored');
});

test('a paired extension comes back with its token; the token works for no other extension', async (t) => {
  const fx = await fixture(t);
  const { ext: first, paired } = await pairOne(fx);

  const again = await extension(fx.port);
  again.send({ type: 'hello', token: paired.token, browser: 'chrome', version: '0.2.1' });
  assert.equal((await again.next()).type, 'welcome');
  assert.equal((await first.closed()).code, 4000, 'the older connection of the same browser is replaced');
  assert.equal(fx.core.browsers.list().length, 1);
  assert.equal(fx.core.browsers.list()[0]!.extension_version, '0.2.1');

  const thief = await extension(fx.port, OTHER_EXTENSION);
  thief.send({ type: 'hello', token: paired.token });
  assert.equal((await thief.next()).type, 'unpaired');
  assert.equal((await thief.closed()).code, 4403);

  const reopened = await BrowserPairings.open(fx.pairingsFile);
  assert.equal((await reopened.verify(paired.token, EXTENSION))?.id, paired.pairing_id, 'pairings survive a restart');
});

test('the owner can refuse a request and remove a pairing', async (t) => {
  const fx = await fixture(t);
  const ext = await extension(fx.port);
  ext.send({ type: 'pair', name: 'Unknown browser' });
  await ext.next();
  const request = (await fx.status()).browsers.pending[0];
  await fx.post('/api/browser/pairing', { id: request.id, approve: false });
  assert.equal((await ext.next()).type, 'pair_denied');
  assert.equal((await ext.closed()).code, 4403);
  assert.deepEqual((await fx.status()).browsers.paired, []);

  const { ext: paired, paired: answer } = await pairOne(fx);
  await fx.post('/api/browser/unpair', { id: answer.pairing_id });
  assert.equal((await paired.closed()).code, 4000, 'removing a pairing ends its connection');
  assert.deepEqual(fx.core.browsers.list(), []);
  const back = await extension(fx.port);
  back.send({ type: 'hello', token: answer.token });
  assert.equal((await back.next()).type, 'unpaired', 'and its token stops working');
});

test('a request that leaves while waiting disappears from the status page', async (t) => {
  const fx = await fixture(t);
  const ext = await extension(fx.port);
  ext.send({ type: 'pair', name: 'Chrome' });
  await ext.next();
  ext.socket.close();
  await ext.closed();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual((await fx.status()).browsers.pending, []);
});

test('the server keeps an idle extension awake and drops one that stopped answering', async (t) => {
  const fx = await fixture(t, { keepaliveMs: 40, silenceLimitMs: 150 });
  const { ext } = await pairOne(fx);
  const raw: string[] = [];
  ext.socket.on('message', (data) => raw.push(JSON.parse(data.toString()).type));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(raw.filter((type) => type === 'ping').length >= 1, 'pings arrive while idle');
  assert.equal(ext.isClosed(), false);
  // This extension never answers the pings.
  assert.equal((await ext.closed()).code, 1006, 'a silent connection is dropped');
  // The server notices its own end closing a moment after the client does.
  for (let waited = 0; fx.core.browsers.list().length > 0 && waited < 1000; waited += 10) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(fx.core.browsers.list(), []);
});

test('a job fails clearly when the browser disconnects, is too slow, or the call is cancelled', async (t) => {
  const fx = await fixture(t);
  const { ext } = await pairOne(fx);

  const slow = fx.core.browsers.dispatch({ action: 'inspect' }, { timeoutMs: 50 });
  await ext.next();
  await assert.rejects(slow, (error: ToolFailure) => error.code === 'BROWSER_TIMEOUT' && /did not answer/.test(error.message));
  assert.equal((await ext.next()).type, 'cancel', 'the extension is told to stop');

  const controller = new AbortController();
  const cancelled = fx.core.browsers.dispatch({ action: 'inspect' }, { signal: controller.signal });
  await ext.next();
  controller.abort();
  await assert.rejects(cancelled, { code: 'BROWSER_CANCELLED' });
  assert.equal((await ext.next()).type, 'cancel');

  const lost = fx.core.browsers.dispatch({ action: 'inspect' });
  await ext.next();
  ext.socket.terminate();
  await assert.rejects(lost, { code: 'BROWSER_DISCONNECTED' });
});

test('an answer from another browser cannot complete a job', () => {
  const hub = new BrowserHub();
  const sent: Record<string, unknown>[] = [];
  const mine = { pairingId: 'p1', name: 'a', browser: 'chrome', extensionVersion: '1', send: (m: Record<string, unknown>) => sent.push(m), close: () => undefined };
  const other = { ...mine, pairingId: 'p2', send: () => undefined };
  hub.attach(other);
  hub.attach(mine);
  let settled = false;
  void hub.dispatch({ action: 'inspect' }, { timeoutMs: 1000 }).then(() => (settled = true), () => (settled = true));
  const jobId = sent[0]!.id as string;
  hub.answer(other, jobId, { forged: true });
  assert.equal(settled, false);
  hub.answer(mine, jobId, { ok: true });
});
