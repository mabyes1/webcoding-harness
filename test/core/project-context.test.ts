import assert from 'node:assert/strict';
import test from 'node:test';
import { createCore } from '../../src/core/core.ts';
import { loadProjectContext, serverInstructions } from '../../src/core/project-context.ts';
import { createMcp } from '../../src/mcp.ts';
import { callTool, makeTree, tempDir } from '../helpers.ts';

test("a workspace's instruction files reach the server instructions and server_info", async (t) => {
  const root = await tempDir(t);
  await makeTree(root, [
    { path: 'AGENTS.md', text: '# Rules\nSpeak Traditional Chinese.\n' },
    { path: 'app/CLAUDE.md', text: 'app rules' },
    { path: 'app/deep/one/two/AGENTS.md', text: 'deep rules' },
    { path: 'node_modules/pkg/AGENTS.md', text: 'not ours' },
    { path: '.hidden/AGENTS.md', text: 'not listed' },
  ]);
  const context = await loadProjectContext(root);
  assert.deepEqual(context.rootFiles, [{ path: 'AGENTS.md', content: '# Rules\nSpeak Traditional Chinese.\n', truncated: false }]);
  assert.deepEqual(context.nestedFiles, ['app/CLAUDE.md', 'app/deep/one/two/AGENTS.md']);

  const instructions = serverInstructions(context);
  assert.match(instructions, /Use apply_patch to change files/);
  assert.match(instructions, /Project instructions from AGENTS\.md:\n# Rules\nSpeak Traditional Chinese\./);
  assert.match(instructions, /- app\/CLAUDE\.md\n- app\/deep\/one\/two\/AGENTS\.md$/);

  const core = await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null });
  const mcp = createMcp({ core, startedAt: new Date() });
  const info = await callTool(mcp, 'server_info');
  assert.deepEqual(info.data.project_context.root_files, ['AGENTS.md']);
  assert.deepEqual(info.data.project_context.nested_files, ['app/CLAUDE.md', 'app/deep/one/two/AGENTS.md']);
  assert.deepEqual(info.data.workspace_allowlist, [{ name: 'ws', path: root }]);
  assert.ok(info.data.tools.includes('human_help_me'));
  assert.match(info.text, /Project instructions \(read with read_file before changing files under their folders\): AGENTS\.md, app\/CLAUDE\.md/);
});

test('the computer is named to the model, so it can tell several apart', async (t) => {
  const root = await tempDir(t);
  assert.match(serverInstructions(null, { computer: 'laptop' }), /^These tools act on the user's computer named "laptop"\./);
  assert.doesNotMatch(serverInstructions(null), /computer named/);

  const core = await createCore({ computer: 'laptop', workspaces: [{ name: 'ws', path: root }], stateFile: null });
  const info = await callTool(createMcp({ core, startedAt: new Date() }), 'server_info');
  assert.equal(info.data.computer, 'laptop');
  assert.match(info.text, /^webcoding-harness \S+ on laptop\n/);
});

test('a large root instruction file is cut, and the cut is marked', async (t) => {
  const root = await tempDir(t);
  await makeTree(root, [{ path: 'CLAUDE.md', repeat: ['好', 10_000] }]);
  const context = await loadProjectContext(root);
  assert.equal(context.rootFiles[0]!.truncated, true);
  assert.ok(Buffer.byteLength(context.rootFiles[0]!.content) <= 16 * 1024);
  assert.ok(!context.rootFiles[0]!.content.includes('�'), 'no broken character at the cut');
  assert.match(serverInstructions(context), /Project instructions from CLAUDE\.md \[truncated\]/);
});
