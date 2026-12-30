// End-to-end check of desktop_use with the real helper on a real window. Windows only.
//   node test/e2e/desktop-use.e2e.ts
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createCore } from '../../src/core/core.ts';
import { Desktop } from '../../src/core/desktop.ts';
import { createMcp } from '../../src/mcp.ts';
import { WindowsDesktopDriver } from '../../src/platform/windows-desktop.ts';
import { desktopTools } from '../../src/tools/desktop-use.ts';
import { callTool } from '../helpers.ts';

const dir = await mkdtemp(path.join(os.tmpdir(), 'wch-desktop-'));
const exe = path.join(dir, 'TestApp.exe');
const csc = path.join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
execFileSync(csc, ['/nologo', '/target:winexe', `/out:${exe}`, fileURLToPath(new URL('./desktop/TestApp.cs', import.meta.url))]);

const title = `Desktop test ${process.pid}`;
const app = spawn(exe, [title], { stdio: 'ignore' });
let holder: ReturnType<typeof spawn> | undefined;
const desktop = new Desktop(new WindowsDesktopDriver(path.join(dir, 'bin')));
const core = await createCore({ workspaces: [{ name: 'w', path: dir }], stateFile: null });
const mcp = createMcp({ core, startedAt: new Date(), extraTools: desktopTools(desktop) });

let front: number | undefined;
/** Actions after which another window was in front. */
const stolen: string[] = [];

async function use(args: object, expected = true) {
  const started = performance.now();
  const answer = await callTool(mcp, 'desktop_use', args);
  console.log(`${answer.isError ? '✖' : '✔'} ${JSON.stringify(args)} ${Math.round(performance.now() - started)} ms`);
  assert.equal(!answer.isError, expected, answer.text);
  const now = await foreground();
  if (now !== front) stolen.push(JSON.stringify(args));
  front = now;
  return answer;
}
/** The number of the control whose line contains this. */
function numberOf(text: string, label: string): number {
  const match = new RegExp(`\\[(\\d+)\\] ${label}`).exec(text);
  assert.ok(match, `no ${label} in:\n${text}`);
  return Number(match[1]);
}
const foreground = async () => (await desktop.windows()).find((window) => window.front)?.window;

try {
  let main: { window: number } | undefined;
  let approval: { window: number } | undefined;
  for (let i = 0; i < 50 && !(main && approval); i++) {
    await sleep(100);
    const { windows } = (await callTool(mcp, 'desktop_use', { action: 'list_windows' })).data;
    main = windows.find((window: { title: string }) => window.title === title);
    approval = windows.find((window: { pid: number; title: string }) => window.pid === app.pid && window.title.startsWith('WebCoding'));
  }
  assert.ok(main && approval, 'the test app did not open');
  const window = main.window;
  front = await foreground();
  if (front === undefined) {
    // Nobody is at the computer, so nothing visible is in front. Without that, the check below would prove nothing.
    holder = spawn(exe, [`${title} front`, 'front'], { stdio: 'ignore' });
    for (let i = 0; i < 50 && front === undefined; i++) {
      await sleep(100);
      front = await foreground();
    }
  }
  assert.ok(front !== undefined, 'no window is in front, so taking the focus could not be noticed');
  assert.notEqual(front, window);

  const { text } = await use({ action: 'inspect', window });
  console.log(text);
  assert.match(text, /pressed 0/);
  assert.match(text, /edit "Your name" = "before" \(set_text\)/);
  assert.match(text, /password, not readable/);
  assert.doesNotMatch(text, /hunter2/);
  assert.match(text, /"Not now" \(disabled\)/);

  const count = numberOf(text, 'button "Count"');
  assert.match((await use({ action: 'press', element: count })).text, /pressed 1/);
  const second = (await use({ action: 'press', element: count })).text;
  assert.match(second, /pressed 2/);
  assert.equal(numberOf(second, 'button "Count"'), count, 'numbers stay the same');
  assert.match((await use({ action: 'press', element: numberOf(text, 'checkbox "Remember"') })).text, /"Remember" \(on/);
  assert.match((await use({ action: 'set_text', element: numberOf(text, 'edit "Your name"'), text: '小明 "quoted" \\ 🙂' })).text, /= "小明 \\"quoted\\" \\\\ 🙂"/);
  assert.match((await use({ action: 'select', element: numberOf(text, 'listitem "fruit 2"') })).text, /"fruit 2" \(selected/);
  assert.match((await use({ action: 'scroll', element: numberOf(text, 'list "Fruit"') })).text, /fruit 9/);
  await use({ action: 'press', element: numberOf(text, 'button "Not now"') }, false);
  const secret = /\[(\d+)\] edit "Secret"/.exec(text);
  if (secret) assert.match((await use({ action: 'set_text', element: Number(secret[1]), text: 'x' }, false)).text, /PASSWORD_FIELD/);

  assert.match((await use({ action: 'press', element: numberOf(text, 'button "Delete all"') })).text, /deleted/);
  const dialog = (await use({ action: 'press', element: numberOf(text, 'button "Ask"') })).text;
  assert.match(dialog, /question"[^]*Delete the file\?/);
  await use({ action: 'press', element: numberOf(dialog, 'button "No"') });
  assert.match((await use({ action: 'inspect', window })).text, /answered No/);
  assert.match((await use({ action: 'inspect', window: approval.window }, false)).text, /OWN_WINDOW/);

  // The same by name, in one call, through a dialog and back.
  const series = await use({
    action: 'sequence',
    app: title,
    steps: [
      { action: 'set_text', target: 'Your name', text: 'series' },
      { action: 'press', target: 'Count' },
      { action: 'press', target: 'Count' },
      { action: 'press', target: 'Remember' },
      { action: 'press', target: 'Ask' },
      { action: 'press', target: 'No' },
      { action: 'press', target: 'Count' },
    ],
  });
  const times: number[] = [];
  for (let i = 0; i < 10; i++) {
    const started = performance.now();
    await callTool(mcp, 'desktop_use', { action: 'press', app: title, target: 'Remember', find: 'Remember' });
    times.push(Math.round(performance.now() - started));
  }
  assert.ok(times.toSorted((a, b) => a - b)[5]! < 400, `one press took ${times.join(' ')} ms`);
  console.log(`one press by name and reading the result, 10 times: ${times.join(' ')} ms`);
  console.log(series.text.split('\n\n')[0]);
  assert.match(series.text, /= "series"/);
  assert.match(series.text, /pressed 5/);
  assert.match(series.text, /"Remember" \(off/);

  const shot = await use({ action: 'screenshot', window });
  assert.ok(shot.data.screenshot.width > 300);
  assert.deepEqual(stolen, [], 'the window in front must not change');

  // An app that stops answering must not take the server with it.
  await use({ action: 'press', element: numberOf(text, 'button "Hang"') });
  const started = performance.now();
  await use({ action: 'inspect', window }, false);
  assert.ok(performance.now() - started < 14_000);
  await use({ action: 'list_windows' });
  console.log('all good');
} finally {
  desktop.close();
  app.kill();
  holder?.kill();
  await sleep(300);
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
