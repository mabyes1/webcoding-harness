import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import * as z from 'zod/v4';
import { platformOf } from '../src/clients.ts';
import { createConsole } from '../src/console/server.ts';
import { ActivityLog } from '../src/core/activity.ts';
import { createCore } from '../src/core/core.ts';
import { createMcp } from '../src/mcp.ts';
import { defineTool } from '../src/tools/tool.ts';
import { callTool, makeTree, tempDir } from './helpers.ts';

const CHATGPT = { owner: 'client-gpt', headers: { 'user-agent': 'openai-mcp/1.0.0' } };

/** A tool that waits until the test lets it finish, so a running call can be observed. */
function gatedTool() {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const tool = defineTool({
    name: 'slow_tool',
    title: 'Slow tool',
    description: 'Waits for the test.',
    input: { intent: z.string().optional(), text: z.string().default(''), count: z.int().default(3) },
    async run(args) {
      await gate;
      return { length: args.text.length };
    },
    render: (result) => `length ${result.length}`,
  });
  return { tool, release };
}

async function fixture(t: TestContext) {
  // Registered before the temporary directory, so pending writes finish before it is removed.
  let flush: () => Promise<void> = async () => undefined;
  t.after(() => flush());
  const root = await tempDir(t);
  await makeTree(root, [{ path: 'ws/readme.txt', text: 'main readme\n' }]);
  const activityDir = path.join(root, 'activity');
  const core = await createCore({ workspaces: [{ name: 'ws', path: path.join(root, 'ws') }], stateFile: null, activityDir });
  flush = () => core.activity.flush();
  const gated = gatedTool();
  const startedAt = new Date();
  const mcp = createMcp({
    core,
    startedAt,
    extraTools: [gated.tool],
    clientName: (id) => (id === 'client-gpt' ? 'ChatGPT' : undefined),
  });
  const console = createConsole({
    core,
    startedAt,
    port: 8791,
    mcpUrl: 'http://127.0.0.1:8790/mcp',
    publicMcpUrls: ['https://mcp.example.com/mcp'],
    login: true,
  });
  return { root, activityDir, core, mcp, console, gated };
}

function consoleGet(handler: { fetch(request: Request): Promise<Response> }, pathname: string, host = '127.0.0.1:8791') {
  return handler.fetch(new Request(`http://${host}${pathname}`, { headers: { host } }));
}

test('every tool call is recorded with who made it, what it asked and how it ended', async (t) => {
  const { core, mcp } = await fixture(t);
  await callTool(mcp, 'read_file', { path: 'readme.txt' }, CHATGPT);
  await callTool(mcp, 'read_file', { path: '../outside.txt' }, CHATGPT);
  await callTool(mcp, 'list_dir', {});

  const [read, refused, listed] = core.activity.since(0).events;
  assert.equal(read!.tool, 'read_file');
  assert.deepEqual(read!.caller, { id: 'client-gpt', name: 'ChatGPT', platform: 'chatgpt' });
  assert.deepEqual(read!.args, { path: 'readme.txt' }, 'defaults the model did not choose are left out');
  assert.equal(read!.status, 'ok');
  assert.equal(typeof read!.duration_ms, 'number');
  assert.match(read!.summary!, /main readme/);

  assert.equal(refused!.status, 'error');
  assert.equal(refused!.error!.code, 'PATH_OUTSIDE_WORKSPACE');
  assert.match(refused!.summary!, /^PATH_OUTSIDE_WORKSPACE: /);

  assert.deepEqual(listed!.caller, { id: null, name: null, platform: 'local' });
  assert.ok(read!.id < refused!.id && refused!.id < listed!.id);
});

test('a running call shows up at once and changes when it ends', async (t) => {
  const { core, mcp, gated } = await fixture(t);
  const call = callTool(mcp, 'slow_tool', { intent: 'Measure the text', text: 'x'.repeat(5000) }, CHATGPT);
  // Let the request reach the tool.
  while (core.activity.since(0).events.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));

  const before = core.activity.since(0);
  const running = before.events[0]!;
  assert.equal(running.status, 'running');
  assert.equal(running.intent, 'Measure the text');
  assert.equal('intent' in running.args, false, 'the intent is shown once, not again among the arguments');
  assert.match(running.args.text as string, /^x{2000}… \(3000 more characters\)$/);

  gated.release();
  await call;
  const after = core.activity.since(before.revision);
  assert.equal(after.events.length, 1, 'only what changed since the last answer');
  assert.equal(after.events[0]!.id, running.id);
  assert.equal(after.events[0]!.status, 'ok');
  assert.equal(after.events[0]!.summary, 'length 5000');
  assert.deepEqual(core.activity.since(after.revision).events, []);
});

test('finished calls are kept on disk and read back after a restart', async (t) => {
  const { core, mcp, activityDir } = await fixture(t);
  await callTool(mcp, 'read_file', { path: 'readme.txt' }, CHATGPT);
  await callTool(mcp, 'list_dir', {});
  await core.activity.flush();
  // A broken line, as a crash in the middle of a write would leave, and a file past the retention period.
  const [day] = await readdir(activityDir);
  await writeFile(path.join(activityDir, day!), '{"id": 99, "tool"', { flag: 'a' });
  await writeFile(path.join(activityDir, '2000-01-01.jsonl'), '{"id":1,"tool":"read_file"}\n');

  const reopened = await ActivityLog.open(activityDir);
  const events = reopened.since(0).events;
  assert.deepEqual(
    events.map((event) => [event.tool, event.status]),
    [
      ['read_file', 'ok'],
      ['list_dir', 'ok'],
    ],
  );
  assert.equal(events[0]!.caller.name, 'ChatGPT');
  assert.ok(!(await readdir(activityDir)).includes('2000-01-01.jsonl'), 'old days are deleted');
  const next = reopened.start('server_info', { id: null, name: null, platform: 'local' }, {});
  next.finish({ ok: true, text: '' });
  assert.equal(reopened.since(0).events.at(-1)!.id, events[1]!.id + 1, 'ids continue where they left off');
});

test('the console answers only when addressed as this machine', async (t) => {
  const { console } = await fixture(t);
  assert.equal((await consoleGet(console, '/api/status')).status, 200);
  assert.equal((await consoleGet(console, '/api/status', 'localhost:8791')).status, 200);
  for (const host of ['myhost.example.ts.net','127.0.0.1:8790', 'attacker.example:8791', '127.0.0.1']) {
    assert.equal((await consoleGet(console, '/api/status', host)).status, 403, host);
  }
  const put = await console.fetch(
    new Request('http://127.0.0.1:8791/api/status', { method: 'PUT', headers: { host: '127.0.0.1:8791' }, body: '{}' }),
  );
  assert.equal(put.status, 405);
  const wrongHostPost = await console.fetch(
    new Request('http://127.0.0.1:8791/api/mode', {
      method: 'POST',
      headers: { host: 'attacker.example:8791', 'content-type': 'application/json' },
      body: '{"mode":"yolo"}',
    }),
  );
  assert.equal(wrongHostPost.status, 403);
});

test('the console reports the server and pages through the activity', async (t) => {
  const { console, mcp } = await fixture(t);
  const status = (await (await consoleGet(console, '/api/status')).json()) as any;
  assert.equal(status.mode, 'trusted');
  assert.equal(status.login, true);
  assert.deepEqual(status.public_mcp_urls, ['https://mcp.example.com/mcp']);
  assert.deepEqual(
    status.workspaces.map((workspace: { name: string }) => workspace.name),
    ['ws'],
  );
  assert.equal(status.running_commands, 0);

  await callTool(mcp, 'list_dir', {});
  const first = (await (await consoleGet(console, '/api/activity')).json()) as any;
  assert.equal(first.started_at, status.started_at, 'a client can tell a restarted server from the one it was polling');
  assert.equal(first.events.length, 1);
  await callTool(mcp, 'server_info', {});
  const second = (await (await consoleGet(console, `/api/activity?since=${first.revision}`)).json()) as any;
  assert.deepEqual(
    second.events.map((event: { tool: string }) => event.tool),
    ['server_info'],
  );

  const page = await consoleGet(console, '/');
  assert.match(page.headers.get('content-type')!, /^text\/html/);
  assert.match(page.headers.get('content-security-policy')!, /connect-src 'self'/);
  assert.match(page.headers.get('content-security-policy')!, /frame-ancestors 'self' chrome-extension:/, 'no other site may frame it');
});

function consolePost(
  handler: { fetch(request: Request): Promise<Response> },
  pathname: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return handler.fetch(
    new Request(`http://127.0.0.1:8791${pathname}`, {
      method: 'POST',
      headers: { host: '127.0.0.1:8791', 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
}

test('the owner can switch the mode, and the switch is in the record', async (t) => {
  const { console, core } = await fixture(t);
  const answer = await consolePost(console, '/api/mode', { mode: 'yolo' });
  assert.equal(answer.status, 200);
  assert.equal(((await answer.json()) as any).mode, 'yolo');
  assert.equal(core.mode, 'yolo', 'tools read the mode when they run, so this applies to the next call');
  const recorded = core.activity.since(0).events.at(-1)!;
  assert.equal(recorded.tool, 'set_mode');
  assert.deepEqual(recorded.args, { mode: 'yolo', previous: 'trusted' });
  assert.equal(recorded.caller.platform, 'local');

  assert.equal((await consolePost(console, '/api/mode', { mode: 'admin' })).status, 400);
  assert.equal(core.mode, 'yolo');
});

test('no other web page can change anything through the console', async (t) => {
  const { console, core } = await fixture(t);
  const attempts: [string, Record<string, string>][] = [
    ['a page elsewhere', { origin: 'https://attacker.example' }],
    ['a cross-site fetch', { 'sec-fetch-site': 'cross-site' }],
    ['a same-site page on another port', { origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-site' }],
    ['a plain form post', { 'content-type': 'text/plain' }],
  ];
  for (const [label, headers] of attempts) {
    const answer = await consolePost(console, '/api/mode', { mode: 'yolo' }, headers);
    assert.ok(answer.status === 403 || answer.status === 415, `${label}: ${answer.status}`);
  }
  assert.equal(core.mode, 'trusted');
  const fromThePage = await consolePost(console, '/api/mode', { mode: 'yolo' }, { origin: 'http://127.0.0.1:8791', 'sec-fetch-site': 'same-origin' });
  assert.equal(fromThePage.status, 200, 'the console page itself may');
});

test('the owner can stop the server from the console', async (t) => {
  const root = await tempDir(t);
  const core = await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null });
  let stopped = 0;
  const handler = createConsole({
    core,
    startedAt: new Date(),
    port: 8791,
    mcpUrl: 'http://127.0.0.1:8790/mcp',
    publicMcpUrls: [],
    login: false,
    onShutdown: () => (stopped += 1),
  });
  const answer = await consolePost(handler, '/api/shutdown', {});
  assert.equal(answer.status, 202);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(stopped, 1);
});

test('callers are told apart by the name they registered with and their user agent', () => {
  assert.equal(platformOf('ChatGPT', 'openai-mcp/1.0.0', true), 'chatgpt');
  assert.equal(platformOf('Google', 'Google', true), 'gemini');
  assert.equal(platformOf(null, 'Google', true), 'gemini');
  assert.equal(platformOf('Claude', null, true), 'claude');
  assert.equal(platformOf('Some tool', 'node', true), 'other');
  assert.equal(platformOf(null, 'node', false), 'local');
});

// ---------- human_help_me: questions answered on the status page ----------

async function waitForQuestion(core: Awaited<ReturnType<typeof createCore>>) {
  for (let i = 0; i < 100 && core.help.pending().length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const [question] = core.help.pending();
  assert.ok(question, 'the question never reached the status page');
  return question;
}

test('without a status page, human_help_me tells the model to ask in its reply', async (t) => {
  const { mcp } = await fixture(t);
  const result = await callTool(mcp, 'human_help_me', { reason: 'physical_action', request: 'Plug in the phone.', expected_result: 'adb devices lists it' });
  assert.equal(result.data.status, 'human_action_required');
  assert.equal(result.data.delivery, 'chat');
  assert.match(result.text, /ask them in your reply/);
  assert.match(result.text, /Request: Plug in the phone\./);
  assert.match(result.text, /Expected result: adb devices lists it/);
});

test('a question waits on the status page until the owner answers it', async (t) => {
  const { mcp, console, core } = await fixture(t);
  core.help.reachable = true;
  const call = callTool(mcp, 'human_help_me', { reason: 'need_decision', request: 'Which port?', return_to_agent: 'the port number' }, CHATGPT);
  const question = await waitForQuestion(core);
  const status = (await (await console.fetch(new Request('http://127.0.0.1:8791/api/status', { headers: { host: '127.0.0.1:8791' } }))).json()) as any;
  assert.equal(status.human_help[0].request, 'Which port?');
  assert.equal(status.human_help[0].caller.platform, 'chatgpt');
  assert.equal((await consolePost(console, '/api/human-help/typing', { id: question.id })).status, 200);
  const answered = await consolePost(console, '/api/human-help', { id: question.id, outcome: 'done', answer: '8080' });
  assert.equal(answered.status, 200);
  const result = await call;
  assert.equal(result.data.status, 'human_completed');
  assert.equal(result.data.answer, '8080');
  assert.match(result.text, /replied:\n8080$/);
  assert.equal(core.help.pending().length, 0);
  assert.equal((await consolePost(console, '/api/human-help', { id: question.id, outcome: 'done' })).status, 404, 'answered once only');
});

test('a skipped question lets the model carry on; chat_only never waits', async (t) => {
  const { mcp, console, core } = await fixture(t);
  core.help.reachable = true;
  const call = callTool(mcp, 'human_help_me', { reason: 'faster_by_human', request: 'Click OK.' });
  const question = await waitForQuestion(core);
  await consolePost(console, '/api/human-help', { id: question.id, outcome: 'skip' });
  const result = await call;
  assert.equal(result.data.status, 'human_declined');
  assert.equal(result.data.agent_action, 'continue_best_effort');
  const chat = await callTool(mcp, 'human_help_me', { reason: 'other', request: 'Say hi.', delivery: 'chat_only' });
  assert.equal(chat.data.status, 'human_action_required');
  assert.equal(core.help.pending().length, 0);
});

test('an unanswered question times out, and typing gives the owner more time', async () => {
  const { HelpDesk } = await import('../src/core/human-help.ts');
  const desk = new HelpDesk();
  const caller = { id: null, name: 'test', platform: 'local' } as const;
  const question = { caller, reason: 'other', request: 'x', expected_result: '', return_to_agent: '', mode: 'prefer_human' } as const;
  const started = Date.now();
  const answer = desk.ask(question, 150);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(desk.touch(desk.pending()[0]!.id));
  assert.deepEqual(await answer, { outcome: 'timeout', answer: '' });
  assert.ok(Date.now() - started >= 240, 'typing restarted the clock');
  const aborted = new AbortController();
  const abandoned = desk.ask(question, 10_000, aborted.signal);
  aborted.abort();
  assert.equal((await abandoned).outcome, 'cancelled');
  assert.equal(desk.pending().length, 0);
});


test('a question answered in the tray window is reported as desktop; desktop_only needs the tray', async (t) => {
  const { mcp, console, core } = await fixture(t);
  core.help.reachable = true;
  const noTray = await callTool(mcp, 'human_help_me', { reason: 'gui_required', request: 'Press OK.', delivery: 'desktop_only' });
  assert.equal(noTray.data.status, 'human_action_required', 'no tray window to show it in: ask in the chat');
  // The tray polls the status with its header; from then on questions open a window too.
  await console.fetch(new Request('http://127.0.0.1:8791/api/status', { headers: { host: '127.0.0.1:8791', 'x-webcoding-tray': '1' } }));
  const call = callTool(mcp, 'human_help_me', { reason: 'gui_required', request: 'Press OK.', delivery: 'desktop_only' });
  const question = await waitForQuestion(core);
  await consolePost(console, '/api/human-help', { id: question.id, outcome: 'done', answer: 'pressed', via: 'desktop' });
  const answered = await call;
  assert.equal(answered.data.status, 'human_completed');
  assert.equal(answered.data.delivery, 'desktop_qa');
  const onPage = callTool(mcp, 'human_help_me', { reason: 'other', request: 'Say yes.' });
  const second = await waitForQuestion(core);
  await consolePost(console, '/api/human-help', { id: second.id, outcome: 'done', answer: 'yes' });
  assert.equal((await onPage).data.delivery, 'web_qa', 'answered on the status page');
});