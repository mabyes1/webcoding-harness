import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createCore } from '../../src/core/core.ts';
import { createMcp } from '../../src/mcp.ts';
import { defineTool } from '../../src/tools/tool.ts';
import { callTool, makeTree, post, rpcMessage, tempDir } from '../helpers.ts';

/** Two workspaces, `main` (the default) and `other`, and a state file next to them. */
async function fixture(t: TestContext) {
  const temp = await tempDir(t);
  await makeTree(temp, [
    { path: 'main/readme.txt', text: 'main readme\n' },
    { path: 'main/Alpha/notes.txt', text: 'alpha notes\n' },
    { path: 'main/beta/notes.txt', text: 'beta notes\n' },
    { path: 'main/beta/deep/file.txt', text: 'deep\n' },
    { path: 'other/readme.txt', text: 'other readme\n' },
  ]);
  const workspaces = [
    { name: 'main', path: path.join(temp, 'main') },
    { name: 'other', path: path.join(temp, 'other') },
  ];
  const stateFile = path.join(temp, 'state', 'owner-state.json');
  const start = async (configured = workspaces) =>
    createMcp({ core: await createCore({ workspaces: configured, stateFile }), startedAt: new Date() });
  return { temp, workspaces, stateFile, start, mcp: await start() };
}

test('every tool is listed with a title, a description, strict arguments, annotations and an output schema', async (t) => {
  const { mcp } = await fixture(t);
  const { result } = await rpcMessage(await post(mcp, 'tools/list', {}));

  assert.deepEqual(
    result.tools.map((tool: { name: string }) => tool.name),
    [
      'server_info',
      'check_exec_environment',
      'get_default_cwd',
      'set_default_cwd',
      'read_file',
      'list_dir',
      'list_files',
      'search_text',
      'apply_patch',
      'exec_command',
      'write_stdin',
      'kill_session',
      'read_output',
      'git_status',
      'git_diff',
      'git_log',
      'request_permissions',
      'browser_use',
      'view_image',
      'human_help_me',
    ],
  );
  for (const tool of result.tools) {
    assert.ok(tool.title, `${tool.name} has a title`);
    assert.ok(tool.description.length > 40, `${tool.name} has a description`);
    assert.equal(tool.inputSchema.type, 'object', tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} rejects unknown arguments`);
    assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', `${tool.name} says whether it is read-only`);
    assert.ok(tool.outputSchema, `${tool.name} declares an output schema`);
  }
  const annotations = Object.fromEntries(result.tools.map((tool: { name: string; annotations: { readOnlyHint: boolean } }) => [tool.name, tool.annotations.readOnlyHint]));
  for (const name of ['read_file', 'list_dir', 'list_files', 'search_text', 'git_status', 'git_diff', 'git_log']) {
    assert.equal(annotations[name], true, `${name} is read-only`);
  }
  for (const name of ['apply_patch', 'exec_command', 'browser_use']) {
    assert.equal(annotations[name], false, `${name} changes things`);
  }
});

test('a new caller starts at the root of the first workspace', async (t) => {
  const { mcp, workspaces } = await fixture(t);
  const cwd = await callTool(mcp, 'get_default_cwd');
  assert.equal(cwd.isError, false);
  assert.deepEqual(cwd.data, { ok: true, workspace: workspaces[0]!.path, default_cwd: '.', scope: 'server' });
  assert.equal(cwd.text, 'Default working directory: .');

  const info = await callTool(mcp, 'server_info');
  assert.equal(info.data.workspace_name, 'main');
  assert.equal(info.data.protocol_era, 'modern');
  assert.match(info.text, /^webcoding-harness \S+\nWorkspace: .+\nRelative paths use: \. /);
});

test('set_default_cwd moves where relative paths start', async (t) => {
  const { mcp } = await fixture(t);
  assert.equal((await callTool(mcp, 'read_file', { path: 'notes.txt' })).data.error.code, 'NOT_FOUND');

  const moved = await callTool(mcp, 'set_default_cwd', { path: 'beta' });
  assert.equal(moved.data.default_cwd, 'beta');
  const read = await callTool(mcp, 'read_file', { path: 'notes.txt' });
  assert.equal(read.text, 'beta notes\n');
  assert.equal(read.data.path, 'beta/notes.txt', 'results name files from the workspace root');

  // `path` is always taken from the workspace root, so the same call works from anywhere.
  assert.equal((await callTool(mcp, 'set_default_cwd', { path: 'beta/deep' })).data.default_cwd, 'beta/deep');
  assert.equal((await callTool(mcp, 'set_default_cwd', {})).data.default_cwd, '.');
});

test('set_default_cwd refuses targets that are not directories inside the workspace', async (t) => {
  const { mcp, temp } = await fixture(t);
  const code = async (args: object) => (await callTool(mcp, 'set_default_cwd', args)).data.error?.code;
  assert.equal(await code({ path: 'readme.txt' }), 'NOT_A_DIRECTORY');
  assert.equal(await code({ path: 'missing' }), 'NOT_FOUND');
  assert.equal(await code({ path: '../other' }), 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(await code({ path: path.join(temp, 'other') }), 'ABSOLUTE_PATH_DENIED');
  assert.equal((await callTool(mcp, 'get_default_cwd')).data.default_cwd, '.', 'a refused call changes nothing');
});

test('project_name selects a first-level directory', async (t) => {
  const { mcp } = await fixture(t);
  const select = async (name: string) => (await callTool(mcp, 'set_default_cwd', { project_name: name })).data;
  assert.equal((await select('beta')).default_cwd, 'beta');
  assert.equal((await select('alpha')).default_cwd, 'Alpha', 'a single case-insensitive match is accepted');
  assert.equal((await select('nothing-like-this')).default_cwd, '.', 'an unknown name lands on the root');
  assert.equal((await select('beta/deep')).error.code, 'INVALID_PROJECT_NAME');
  assert.equal((await select('..')).error.code, 'INVALID_PROJECT_NAME');
});

test('switching workspaces keeps a separate default cwd for each', async (t) => {
  const { mcp, workspaces } = await fixture(t);
  await callTool(mcp, 'set_default_cwd', { path: 'beta' });

  const switched = await callTool(mcp, 'set_default_cwd', { workspace: 'OTHER' });
  assert.deepEqual(switched.data, {
    ok: true,
    workspace: workspaces[1]!.path,
    name: 'other',
    default_cwd: '.',
    scope: 'server',
  });
  assert.equal((await callTool(mcp, 'read_file', { path: 'readme.txt' })).text, 'other readme\n');
  assert.equal(
    (await callTool(mcp, 'read_file', { path: path.join(workspaces[0]!.path, 'readme.txt') })).data.error.code,
    'ABSOLUTE_PATH_DENIED',
    'the previous workspace is out of reach after switching',
  );

  const back = await callTool(mcp, 'set_default_cwd', { workspace: workspaces[0]!.path });
  assert.equal(back.data.name, 'main', 'a workspace can also be selected by its configured path');
  assert.equal(back.data.default_cwd, 'beta', 'the cwd it had before is still there');
});

test('a workspace outside the configured list cannot be selected', async (t) => {
  const { mcp, temp } = await fixture(t);
  const refused = await callTool(mcp, 'set_default_cwd', { workspace: temp });
  assert.equal(refused.data.error.code, 'WORKSPACE_NOT_ALLOWED');
  assert.deepEqual(refused.data.error.details.allowed, ['main', 'other']);
  assert.equal(
    (await callTool(mcp, 'set_default_cwd', { workspace: 'other', path: 'x' })).data.error.code,
    'INVALID_ARGUMENT',
  );
});

test('state survives a restart and belongs to the caller', async (t) => {
  const { mcp, start } = await fixture(t);
  await callTool(mcp, 'set_default_cwd', { path: 'beta' }, { owner: 'alice' });
  await callTool(mcp, 'set_default_cwd', { workspace: 'other' }, { owner: 'bob' });

  const restarted = await start();
  const alice = await callTool(restarted, 'get_default_cwd', {}, { owner: 'alice' });
  assert.equal(alice.data.default_cwd, 'beta');
  assert.equal(alice.data.scope, 'oauth_owner_workspace');
  assert.equal((await callTool(restarted, 'server_info', {}, { owner: 'bob' })).data.workspace_name, 'other');
  assert.equal((await callTool(restarted, 'get_default_cwd', {}, { owner: 'carol' })).data.default_cwd, '.');
  assert.equal((await callTool(restarted, 'get_default_cwd')).data.default_cwd, '.', 'unauthenticated callers are separate too');
});

test('a default cwd that was deleted is reported, and can be reset', async (t) => {
  const { mcp, temp } = await fixture(t);
  await callTool(mcp, 'set_default_cwd', { path: 'beta/deep' });
  await rm(path.join(temp, 'main', 'beta', 'deep'), { recursive: true });

  const read = await callTool(mcp, 'read_file', { path: 'file.txt' });
  assert.equal(read.data.error.code, 'NOT_FOUND');
  assert.equal(read.data.error.message, 'Default cwd path no longer exists.');
  assert.equal((await callTool(mcp, 'set_default_cwd', { path: 'beta' })).data.default_cwd, 'beta');
  assert.equal((await callTool(mcp, 'read_file', { path: 'notes.txt' })).text, 'beta notes\n');
});

test('a workspace that is no longer configured blocks tools until another is chosen', async (t) => {
  const { mcp, start, workspaces } = await fixture(t);
  await callTool(mcp, 'set_default_cwd', { workspace: 'other' });

  const reconfigured = await start([workspaces[0]!]);
  const blocked = await callTool(reconfigured, 'read_file', { path: 'readme.txt' });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.data.error.code, 'WORKSPACE_NOT_CONFIGURED');
  assert.match(blocked.text, /Recovery: Call set_default_cwd with workspace set to one of the allowed names/);
  assert.equal((await callTool(reconfigured, 'server_info')).data.workspace_error.code, 'WORKSPACE_NOT_CONFIGURED');

  await callTool(reconfigured, 'set_default_cwd', { workspace: 'main' });
  assert.equal((await callTool(reconfigured, 'read_file', { path: 'readme.txt' })).text, 'main readme\n');
});

test('a failure is a tool result the model can read, not a protocol error', async (t) => {
  const { mcp } = await fixture(t);
  const missing = await callTool(mcp, 'read_file', { path: 'beta/nope.txt' });
  assert.equal(missing.isError, true);
  assert.deepEqual(missing.data, {
    ok: false,
    error: {
      code: 'NOT_FOUND',
      kind: 'runtime_error',
      message: 'Path not found: beta/nope.txt',
      category: 'not_found',
      retryable: false,
      details: {
        requested_path: 'beta/nope.txt',
        base: '.',
        attempted_path: 'beta/nope.txt',
        recovery_hint: 'Check get_default_cwd or use the path relative to the reported base.',
      },
    },
  });
  assert.equal(
    missing.text,
    [
      'NOT_FOUND: Path not found: beta/nope.txt',
      'Current directory (within workspace): .',
      'Attempted path (within workspace): beta/nope.txt',
      'Retry: Check get_default_cwd or use the path relative to the reported base.',
    ].join('\n'),
  );
  assert.equal((await callTool(mcp, 'read_file', { path: '../x' })).data.error.kind, 'policy_denied');
});

test('for ChatGPT an expected failure is an ordinary result, so parallel calls survive it', async (t) => {
  const { mcp } = await fixture(t);
  const asChatGpt = { headers: { 'user-agent': 'openai-mcp/1.0.0' } };
  const forOthers = await callTool(mcp, 'read_file', { path: 'nope.txt' }, { headers: { 'user-agent': 'Google' } });
  const forChatGpt = await callTool(mcp, 'read_file', { path: 'nope.txt' }, asChatGpt);
  assert.equal(forOthers.isError, true);
  assert.equal(forChatGpt.isError, false, 'ChatGPT turns isError into an exception that discards the whole batch');
  // Everything a model needs to see the failure is still there, unchanged.
  assert.equal(forChatGpt.data.ok, false);
  assert.equal(forChatGpt.data.error.code, 'NOT_FOUND');
  assert.deepEqual(forChatGpt.data, forOthers.data);
  assert.equal(forChatGpt.text, forOthers.text);
  assert.match(forChatGpt.text, /^NOT_FOUND: Path not found: nope\.txt/);
  assert.equal((await callTool(mcp, 'read_file', { path: '../x' }, asChatGpt)).isError, false);
  assert.equal((await callTool(mcp, 'read_file', { path: 'readme.txt' }, asChatGpt)).data.ok, true);
});

test('an unexpected error is reported without leaking a stack trace', async (t) => {
  const { stateFile, workspaces } = await fixture(t);
  const broken = defineTool({
    name: 'broken',
    title: 'Broken',
    description: 'Always throws.',
    input: {},
    run: async (): Promise<object> => {
      throw new RangeError('boom');
    },
    render: () => '',
  });
  const mcp = createMcp({
    core: await createCore({ workspaces, stateFile }),
    startedAt: new Date(),
    extraTools: [broken],
  });
  const answer = await callTool(mcp, 'broken');
  assert.equal(answer.isError, true);
  assert.equal(answer.data.error.code, 'INTERNAL_ERROR');
  assert.equal(answer.text, 'INTERNAL_ERROR: RangeError: boom');
  assert.ok(!JSON.stringify(answer.data).includes('.ts:'), 'no file paths from a stack trace');
  const forChatGpt = await callTool(mcp, 'broken', {}, { headers: { 'user-agent': 'openai-mcp/1.0.0' } });
  assert.equal(forChatGpt.isError, true, 'a bug in the server is marked as an error for every client');

  const { result } = await rpcMessage(await post(mcp, 'tools/list', {}));
  assert.equal(result.tools.at(-1).name, 'broken', 'extra tools are listed after the core ones');
});

test('arguments are validated before a tool runs', async (t) => {
  const { mcp } = await fixture(t);
  for (const args of [{ path: 'readme.txt', bogus: 1 }, { path: '' }, { path: 'readme.txt', start_line: 0 }, {}]) {
    const message = await rpcMessage(await post(mcp, 'tools/call', { name: 'read_file', arguments: args }));
    const refused = message.error !== undefined || message.result?.isError === true;
    assert.ok(refused, `accepted ${JSON.stringify(args)}: ${JSON.stringify(message)}`);
  }
});

test('apply_patch edits files relative to the default cwd', async (t) => {
  const { mcp, temp } = await fixture(t);
  await callTool(mcp, 'set_default_cwd', { path: 'beta' });
  const patch = ['*** Begin Patch', '*** Update File: notes.txt', '-beta notes', '+beta notes, edited', '*** Add File: deep/new.txt', '+created', '*** End Patch'].join('\n');

  const preview = await callTool(mcp, 'apply_patch', { patch, dry_run: true, intent: 'Preview the edit' });
  assert.equal(preview.text, 'Patch validated to 2 files (+2 -1).\nM beta/notes.txt\nA beta/deep/new.txt');
  assert.equal((await callTool(mcp, 'read_file', { path: 'notes.txt' })).text, 'beta notes\n', 'a dry run writes nothing');

  const applied = await callTool(mcp, 'apply_patch', { patch, intent: 'Edit the notes' });
  assert.equal(applied.isError, false);
  assert.equal(applied.data.base, 'beta');
  assert.deepEqual(applied.data.affected_files, [
    { path: 'beta/notes.txt', operation: 'update' },
    { path: 'beta/deep/new.txt', operation: 'add' },
  ]);
  assert.equal((await callTool(mcp, 'read_file', { path: 'notes.txt' })).text, 'beta notes, edited\n');
  assert.equal((await callTool(mcp, 'read_file', { path: 'deep/new.txt' })).text, 'created\n');

  const again = await callTool(mcp, 'apply_patch', { patch, intent: 'Apply the same patch twice' });
  assert.equal(again.isError, true);
  assert.equal(again.data.error.code, 'PATCH_CONTEXT_NOT_FOUND');
  assert.match(again.text, /Retry: Read the current file and regenerate this hunk with current context\./);

  const outside = ['*** Begin Patch', `*** Add File: ${path.join(temp, 'other', 'planted.txt')}`, '+x', '*** End Patch'].join('\n');
  assert.equal((await callTool(mcp, 'apply_patch', { patch: outside, intent: 'Write elsewhere' })).data.error.code, 'ABSOLUTE_PATH_DENIED');
});

test('apply_patch requires a stated intent', async (t) => {
  const { mcp } = await fixture(t);
  const patch = '*** Begin Patch\n*** Add File: x.txt\n+x\n*** End Patch\n';
  const blank = await callTool(mcp, 'apply_patch', { patch, intent: '   ' });
  assert.equal(blank.data.error.code, 'INVALID_ARGUMENT');
  const missing = await rpcMessage(await post(mcp, 'tools/call', { name: 'apply_patch', arguments: { patch } }));
  assert.ok(missing.error !== undefined || missing.result?.isError === true);
  assert.equal((await callTool(mcp, 'read_file', { path: 'x.txt' })).data.error.code, 'NOT_FOUND', 'nothing was written');
});

test('an unreadable state file does not stop the server', async (t) => {
  const { stateFile, start, mcp } = await fixture(t);
  await callTool(mcp, 'set_default_cwd', { path: 'beta' });
  await writeFile(stateFile, '{ not json');
  const restarted = await start();
  assert.equal((await callTool(restarted, 'get_default_cwd')).data.default_cwd, '.');
});
