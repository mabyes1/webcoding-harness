import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createCore, type AdminSummary } from '../src/core/core.ts';
import { serverInstructions } from '../src/core/project-context.ts';
import { createMcp } from '../src/mcp.ts';
import { callTool, tempDir } from './helpers.ts';

const IS_WINDOWS = process.platform === 'win32';
const fail = (message: string) => (IS_WINDOWS ? `[Console]::Error.WriteLine('${message}'); exit 5` : `echo '${message}' >&2; exit 5`);

async function fixture(t: TestContext, admin: AdminSummary | null) {
  const root = await tempDir(t);
  const core = await createCore({
    workspaces: [{ name: 'ws', path: root }],
    stateFile: null,
    mode: 'yolo',
    admin: admin === null ? null : { cachedState: () => admin },
  });
  t.after(() => core.exec.close());
  return createMcp({ core, startedAt: new Date() });
}

const CLOSED: AdminSummary = { installed: true, open: false, expires_at: null, locked_until: null };

test('a command refused for want of administrator rights points the model to Admin YOLO', async (t) => {
  const mcp = await fixture(t, CLOSED);
  for (const message of ['Access is denied.', '存取被拒。', 'The requested operation requires elevation.']) {
    const result = await callTool(mcp, 'exec_command', { cmd: fail(message), intent: 'test' });
    assert.equal(result.data.exit_code, 5);
    assert.match(result.data.admin_hint, /admin_mode with action "open" and a clear reason; the user approves it on their computer.* exec_admin_command/, message);
    assert.match(result.text, /\nHint: This looks like it needs administrator rights\./, message);
  }
});

test('the hint says to use exec_admin_command while Admin YOLO is open', async (t) => {
  const mcp = await fixture(t, { installed: true, open: true, expires_at: '2099-01-01T00:00:00Z', locked_until: null });
  const result = await callTool(mcp, 'exec_command', { cmd: fail('Access is denied.'), intent: 'test' });
  assert.match(result.data.admin_hint, /is open until 2099-01-01T00:00:00Z: run the command again with exec_admin_command/);
});

test('no hint without Admin YOLO, or when the command succeeded', async (t) => {
  const without = await fixture(t, null);
  const refused = await callTool(without, 'exec_command', { cmd: fail('Access is denied.'), intent: 'test' });
  assert.equal(refused.data.admin_hint, undefined);
  const notInstalled = await fixture(t, { installed: false, open: false, expires_at: null, locked_until: null });
  assert.equal((await callTool(notInstalled, 'exec_command', { cmd: fail('Access is denied.'), intent: 'test' })).data.admin_hint, undefined);
  const withAdmin = await fixture(t, CLOSED);
  const fine = await callTool(withAdmin, 'exec_command', { cmd: IS_WINDOWS ? "Write-Output 'Access is denied (just a word)'" : "echo 'Access is denied (just a word)'", intent: 'test' });
  assert.equal(fine.data.exit_code, 0);
  assert.equal(fine.data.admin_hint, undefined, 'only failed commands get it');
});

test('server_info, check_exec_environment and the instructions mention Admin YOLO where it is installed', async (t) => {
  const mcp = await fixture(t, CLOSED);
  const info = await callTool(mcp, 'server_info');
  assert.deepEqual(info.data.admin_yolo, CLOSED);
  assert.match(info.text, /\nAdmin YOLO: installed and closed\./);
  const environment = await callTool(mcp, 'check_exec_environment', { tools: ['node'] });
  assert.match(environment.text, /\nAdmin YOLO: installed and closed\./);
  const plain = await fixture(t, null);
  assert.doesNotMatch((await callTool(plain, 'server_info')).text, /Admin YOLO/);

  assert.match(serverInstructions(null, { adminYolo: true }), /This computer has Admin YOLO\. .* admin_mode with action "open" and a clear reason\. The user approves it on their computer/);
  assert.doesNotMatch(serverInstructions(null), /Admin YOLO/);
});
