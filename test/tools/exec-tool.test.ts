import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createCore, type PermissionMode } from '../../src/core/core.ts';
import type { ApprovalProvider, ApprovalRequest } from '../../src/core/permissions.ts';
import { createMcp } from '../../src/mcp.ts';
import { callTool, makeTree, tempDir } from '../helpers.ts';

const IS_WINDOWS = process.platform === 'win32';
const sh = (windows: string, posix: string) => (IS_WINDOWS ? windows : posix);
/** A command the policy treats as irreversible: delete the `build` directory and everything in it. */
const DELETE_BUILD = sh('Remove-Item -Recurse -Force build', 'rm -rf build');

/** Stands in for the human: answers each approval request and remembers what it was asked. */
function fakeApproval(answer: boolean | ((request: ApprovalRequest) => boolean)) {
  const asked: ApprovalRequest[] = [];
  const provider: ApprovalProvider = {
    method: 'test',
    async request(request) {
      asked.push(request);
      return typeof answer === 'function' ? answer(request) : answer;
    },
  };
  return { provider, asked };
}

async function fixture(t: TestContext, mode: PermissionMode, approval: ApprovalProvider | null = null) {
  const root = await tempDir(t);
  await makeTree(root, [
    { path: 'project/readme.txt', text: 'hello\n' },
    { path: 'project/sub/inner.txt', text: 'inner\n' },
    { path: 'project/build/out.txt', text: 'artifact\n' },
  ]);
  const core = await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null, mode, approval });
  t.after(() => core.exec.close());
  const mcp = createMcp({ core, startedAt: new Date() });
  await callTool(mcp, 'set_default_cwd', { path: 'project' });
  const exists = (relative: string) => stat(path.join(root, 'project', relative)).then(() => true, () => false);
  return { root, mcp, exists };
}

type Mcp = Parameters<typeof callTool>[0];
const run = (mcp: Mcp, cmd: string, extra: object = {}) =>
  callTool(mcp, 'exec_command', { cmd, intent: 'Test command', ...extra });
const ask = (mcp: Mcp, cmd: string, extra: object = {}) =>
  callTool(mcp, 'request_permissions', {
    tool_name: 'exec_command',
    permission: 'destructive_command',
    reason: 'Clean the build output',
    arguments: { cmd },
    ...extra,
  });

test('in trusted mode everyday commands run without asking', async (t) => {
  const { root, mcp } = await fixture(t, 'trusted');
  const result = await run(mcp, sh('(Get-Location).Path; Get-Content readme.txt', 'pwd; cat readme.txt'));
  assert.equal(result.isError, false);
  assert.equal(result.data.exit_code, 0);
  const [where, content] = String(result.data.stdout).trim().split(/\r?\n/);
  assert.equal(path.relative(where!, path.join(root, 'project')), '');
  assert.equal(content, 'hello');
  assert.match(result.text, /^Status: exited \| exit code 0 \| \d+ ms\n/);

  const elsewhere = await run(mcp, sh('Get-Content inner.txt', 'cat inner.txt'), { workdir: 'sub' });
  assert.equal(String(elsewhere.data.stdout).trim(), 'inner');
});

test('in trusted mode an irreversible command is held until the user approves it', async (t) => {
  const approval = fakeApproval(true);
  const { root, mcp, exists } = await fixture(t, 'trusted', approval.provider);

  const held = await run(mcp, DELETE_BUILD);
  assert.equal(held.isError, true);
  assert.equal(held.data.error.code, 'PERMISSION_REQUIRED');
  assert.equal(held.data.error.kind, 'policy_denied');
  assert.equal(held.data.error.details.permission, 'destructive_command');
  assert.equal(held.data.status, 'failed');
  assert.match(held.text, /Nothing was executed\.\nRecovery: Call request_permissions with tool_name="exec_command"/);
  assert.equal(await exists('build/out.txt'), true, 'nothing was deleted');
  assert.equal(approval.asked.length, 0, 'being refused does not by itself bother the user');

  const granted = await ask(mcp, DELETE_BUILD);
  assert.equal(granted.isError, false);
  assert.equal(granted.data.status, 'granted');
  assert.equal(granted.data.constraints.same_arguments_required, true);
  assert.match(granted.text, /^Permission granted \(once\) until \d{4}-.*Retry the blocked tool now with the same arguments\.$/);
  assert.deepEqual(
    approval.asked.map((request) => [request.subject, request.reason, request.scope, request.timeoutSeconds]),
    [[`${DELETE_BUILD}\n(in ${path.join(root, 'project')})`, 'Clean the build output', 'once', 75]],
    'the user sees the command and the folder it runs in',
  );

  const done = await run(mcp, DELETE_BUILD);
  assert.equal(done.isError, false);
  assert.equal(done.data.exit_code, 0);
  assert.equal(await exists('build'), false, 'now it ran');

  const again = await run(mcp, DELETE_BUILD);
  assert.equal(again.data.error.code, 'PERMISSION_REQUIRED', 'the approval was for one run');
});

test('an approval covers the folder it was given for, not another one', async (t) => {
  const approval = fakeApproval(true);
  const { mcp, exists } = await fixture(t, 'trusted', approval.provider);
  await ask(mcp, DELETE_BUILD);
  const elsewhere = await run(mcp, DELETE_BUILD, { workdir: 'sub' });
  assert.equal(elsewhere.data.error.code, 'PERMISSION_REQUIRED');
  assert.equal(await exists('build/out.txt'), true);
  const there = await run(mcp, DELETE_BUILD, { yield_time_ms: 5000 });
  assert.equal(there.isError, false, 'other arguments may change');
  assert.equal(await exists('build'), false);
});

test('an approval covers only the command that was shown to the user', async (t) => {
  const approval = fakeApproval(true);
  const { mcp, exists } = await fixture(t, 'trusted', approval.provider);
  await ask(mcp, DELETE_BUILD);
  const other = await run(mcp, sh('Remove-Item -Recurse -Force sub', 'rm -rf sub'));
  assert.equal(other.data.error.code, 'PERMISSION_REQUIRED');
  assert.equal(await exists('sub/inner.txt'), true);
  assert.equal((await run(mcp, DELETE_BUILD)).data.exit_code, 0, 'the approved one still works');
});

test('a session approval covers later irreversible commands until it expires', async (t) => {
  const approval = fakeApproval(true);
  const { mcp, exists } = await fixture(t, 'trusted', approval.provider);
  const granted = await ask(mcp, DELETE_BUILD, { scope: 'session', ttl_seconds: 120 });
  assert.equal(granted.data.constraints.same_arguments_required, false);
  assert.deepEqual(granted.data.warnings, ['Session grant applies to this caller until expiry.']);
  assert.equal((await run(mcp, DELETE_BUILD)).data.exit_code, 0);
  assert.equal((await run(mcp, sh('Remove-Item -Recurse -Force sub', 'rm -rf sub'))).data.exit_code, 0);
  assert.deepEqual([await exists('build'), await exists('sub')], [false, false]);
  assert.equal(approval.asked.length, 1, 'the user was asked once');
});

test('when the user says no, nothing runs', async (t) => {
  const approval = fakeApproval(false);
  const { mcp, exists } = await fixture(t, 'trusted', approval.provider);
  const denied = await ask(mcp, DELETE_BUILD);
  assert.equal(denied.isError, true);
  assert.equal(denied.data.error.code, 'PERMISSION_DENIED');
  assert.match(denied.text, /did not approve the request\.\nRecovery: Do not retry unchanged\./);
  assert.equal((await run(mcp, DELETE_BUILD)).data.error.code, 'PERMISSION_REQUIRED');
  assert.equal(await exists('build/out.txt'), true);
});

test('without a way to ask, irreversible commands stay refused and say so', async (t) => {
  const { mcp, exists } = await fixture(t, 'trusted', null);
  const held = await run(mcp, DELETE_BUILD);
  assert.equal(held.data.error.code, 'PERMISSION_REQUIRED');
  assert.equal(held.data.error.retryable, false);
  assert.match(held.text, /Recovery: This server has no way to ask the user for approval\./);
  const asked = await ask(mcp, DELETE_BUILD);
  assert.equal(asked.data.error.code, 'APPROVAL_UNAVAILABLE');
  assert.equal(await exists('build/out.txt'), true);

  const environment = await callTool(mcp, 'check_exec_environment');
  assert.deepEqual(environment.data.approval, { available: false, method: null });
  assert.match(environment.text, /^Mode: trusted; irreversible commands are refused: no approval method\./);
});

test('in yolo mode nothing is held and no approval is asked for', async (t) => {
  const approval = fakeApproval(false);
  const { mcp, exists } = await fixture(t, 'yolo', approval.provider);
  assert.equal((await run(mcp, DELETE_BUILD)).data.exit_code, 0);
  assert.equal(await exists('build'), false);
  const granted = await ask(mcp, DELETE_BUILD);
  assert.equal(granted.data.status, 'granted');
  assert.equal(granted.text, 'No approval is needed in yolo mode. Retry the blocked tool.');
  assert.equal(approval.asked.length, 0);
});

test('check_exec_environment reports the mode, the shell and what is installed', async (t) => {
  const approval = fakeApproval(true);
  const { mcp } = await fixture(t, 'trusted', approval.provider);
  const result = await callTool(mcp, 'check_exec_environment', { tools: ['node', 'definitely-not-installed-xyz'] });
  assert.equal(result.data.permission_mode, 'trusted');
  assert.deepEqual(result.data.approval, { available: true, method: 'test' });
  assert.deepEqual(result.data.sessions, { active: 0, limit: 16, available_slots: 16 });
  const tools = Object.fromEntries(result.data.tools.map((tool: { name: string; path: string | null }) => [tool.name, tool.path]));
  assert.ok(tools.node, 'node is on PATH, since it runs this test');
  assert.equal(tools['definitely-not-installed-xyz'], null);
  assert.deepEqual(Object.keys(tools), ['node', 'definitely-not-installed-xyz'], 'only the tools asked about');
  assert.equal(result.data.tools[0].available, true);
  const defaults = await callTool(mcp, 'check_exec_environment', {});
  assert.deepEqual(
    defaults.data.tools.map((tool: { name: string }) => tool.name),
    ['rg', 'fd', 'git', 'node', 'dotnet', 'pwsh', 'powershell', 'python', 'adb'],
    'without a list, the usual developer tools',
  );
  assert.match(result.text, /^Mode: trusted; irreversible commands need approval \(test\)\.\nShell: \S+ on \S+\.\nSessions: 0 of 16 in use\.\nTools: /);
});

test('a bare cd moves the default cwd instead of running', async (t) => {
  // Each command starts in a fresh shell, so a real `cd` would be forgotten immediately.
  const { mcp } = await fixture(t, 'trusted');
  const moved = await run(mcp, 'cd sub');
  assert.equal(moved.isError, false);
  assert.equal(moved.data.cwd_persisted, true);
  assert.equal(moved.data.default_cwd, 'project/sub');
  assert.equal(moved.text, 'Status: exited | exit code 0 | 0 ms\nDefault cwd changed to project/sub and will persist across connector reconnects.');
  assert.equal((await callTool(mcp, 'get_default_cwd')).data.default_cwd, 'project/sub');

  await run(mcp, 'Set-Location -Path ".."');
  assert.equal((await callTool(mcp, 'get_default_cwd')).data.default_cwd, 'project');
});

test('a cd that leaves the workspace, or does more than cd, does not move the default cwd', async (t) => {
  const { mcp } = await fixture(t, 'trusted');
  for (const cmd of ['cd ../..', 'cd $HOME', 'cd nowhere-at-all', sh('cd sub; Get-ChildItem', 'cd sub; ls')]) {
    const result = await run(mcp, cmd);
    assert.notEqual(result.data.cwd_persisted, true, cmd);
  }
  assert.equal((await callTool(mcp, 'get_default_cwd')).data.default_cwd, 'project');
});

test('exec_command checks its arguments before anything runs', async (t) => {
  const { mcp } = await fixture(t, 'yolo');
  const code = async (args: object) => (await run(mcp, sh('Write-Output x', 'echo x'), args)).data.error?.code;
  assert.equal(await code({ workdir: 'sub', cwd: 'build' }), 'INVALID_ARGUMENT');
  assert.equal(await code({ workdir: 'readme.txt' }), 'NOT_A_DIRECTORY');
  assert.equal(await code({ workdir: '../../outside' }), 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(await code({ intent: '  ' }), 'INVALID_ARGUMENT');
  assert.equal(await code({ workdir: 'sub', cwd: 'sub' }), undefined, 'the same directory twice is fine');
});

test('a running command is polled and stopped through the tools', async (t) => {
  const { mcp } = await fixture(t, 'trusted');
  const started = await run(mcp, sh('Write-Output started; Start-Sleep -Seconds 60', 'echo started; sleep 60'), { yield_time_ms: 1500 });
  assert.equal(started.data.status, 'running');
  const id = started.data.session_id;

  const environment = await callTool(mcp, 'check_exec_environment');
  assert.equal(environment.data.sessions.active, 1);

  const polled = await callTool(mcp, 'write_stdin', { session_id: id, yield_time_ms: 100 });
  assert.equal(polled.data.status, 'running');

  const killed = await callTool(mcp, 'kill_session', { session_id: id, signal: 'KILL' });
  assert.equal(killed.data.killed, true);
  assert.equal(killed.text, `Session ${id}: killed (signal SIGKILL).`);

  const output = await callTool(mcp, 'read_output', { output_ref: `session:${id}:stdout` });
  assert.equal(String(output.data.content).trim(), 'started', 'output of a stopped command can still be read');
  assert.equal((await callTool(mcp, 'write_stdin', { session_id: 'no-such-session' })).data.error.code, 'SESSION_NOT_FOUND');
});
