import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { makeTree, tempDir } from './helpers.ts';

const MAIN = path.resolve(import.meta.dirname, '..', 'src', 'main.ts');

test('--stdio serves a local client over stdin and stdout', async (t) => {
  const root = await tempDir(t);
  await makeTree(root, [{ path: 'ws/AGENTS.md', text: 'Be brief.' }]);
  const child = spawn(
    process.execPath,
    [MAIN, '--stdio', '--workspace', path.join(root, 'ws'), '--data-dir', path.join(root, 'data')],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, WEBCODING_OAUTH_PASSWORD: '' } },
  );
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  const replies = new Map<number, (message: any) => void>();
  const stdout: string[] = [];
  lines.on('line', (line) => {
    stdout.push(line);
    const message = JSON.parse(line);
    replies.get(message.id)?.(message);
  });
  let nextId = 1;
  const request = (method: string, params: object = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = nextId++;
      replies.set(id, resolve);
      setTimeout(() => reject(new Error(`no answer to ${method}`)), 15_000);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const init = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'stdio-test', version: '1' },
  });
  assert.equal(init.result.serverInfo.name, 'webcoding-harness');
  assert.match(init.result.instructions, /Use apply_patch to change files/);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const list = await request('tools/list');
  assert.ok(list.result.tools.some((tool: { name: string }) => tool.name === 'read_file'));
  const info = await request('tools/call', { name: 'server_info', arguments: {} });
  assert.equal(info.result.isError, false);
  assert.match(info.result.content[0].text, /Workspace: .*ws/);
  assert.ok(stdout.every((line) => line.startsWith('{')), 'nothing but protocol messages on stdout');

  child.stdin.end();
  const code = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(code, 0, 'the server stops when the client closes stdin');
});
