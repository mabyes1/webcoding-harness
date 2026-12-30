import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createCore, type PermissionMode } from '../src/core/core.ts';
import { APPROVAL_TITLE, Desktop, offLimits, type DesktopDriver, type DesktopRow, type DesktopWindow } from '../src/core/desktop.ts';
import { ToolFailure } from '../src/core/errors.ts';
import { createMcp } from '../src/mcp.ts';
import { desktopTools, matching, renderRow } from '../src/tools/desktop-use.ts';
import { callTool, tempDir } from './helpers.ts';

const win = (window: number, title: string, app: string, extra: Partial<DesktopWindow> = {}): DesktopWindow => ({
  window, title, app, pid: window, minimized: false, front: false, elevated: false, popup: false, ...extra,
});

/** A desktop in memory. `onAct` plays the app's reaction. */
class FakeDriver implements DesktopDriver {
  generation = 1;
  windows: DesktopWindow[] = [win(10, 'Notes', 'notes.exe')];
  rows: Record<number, DesktopRow[]> = {
    10: [
      { n: 1, role: 'button', name: 'Save', actions: ['press'], indent: 0 },
      { n: 2, role: 'button', name: 'Delete', actions: ['press'], indent: 0 },
      { n: 3, role: 'edit', name: 'Title', value: 'old', actions: ['set_text'], indent: 0 },
      { role: 'text', name: 'Ready', indent: 0 },
    ],
  };
  calls: { method: string; params: Record<string, unknown>; firstNumber: number }[] = [];
  onAct: (params: Record<string, unknown>) => unknown = () => ({ answered: true });

  async request<T>(method: string, params: Record<string, unknown>, options: { firstNumber: number }): Promise<T> {
    this.calls.push({ method, params, firstNumber: options.firstNumber });
    if (method === 'windows') return this.windows as T;
    if (method === 'act') return this.onAct(params) as T;
    const window = this.windows.find((candidate) => candidate.window === params.window);
    if (!window) throw new ToolFailure('WINDOW_NOT_FOUND', 'That window is not open.');
    if (method === 'read') return { rows: this.rows[window.window] ?? [], truncated: false } as T;
    if (method === 'restore') window.minimized = false;
    if (method === 'screenshot') return { width: 2, height: 1, mime_type: 'image/jpeg', data: 'AAAA' } as T;
    return window as T;
  }
  close() {}
  get acts() {
    return this.calls.filter((call) => call.method === 'act').map((call) => call.params);
  }
}

async function setup(t: TestContext, options: { mode?: PermissionMode } = {}) {
  const driver = new FakeDriver();
  const desktop = new Desktop(driver);
  const core = await createCore({ workspaces: [{ name: 'w', path: await tempDir(t) }], stateFile: null, mode: options.mode ?? 'trusted' });
  const mcp = createMcp({ core, startedAt: new Date(), extraTools: desktopTools(desktop) });
  const use = (args: object, owner?: string) => callTool(mcp, 'desktop_use', args, owner ? { owner } : {});
  return { driver, use };
}

test('windows are listed without popups, and those off limits are marked', async (t) => {
  const { driver, use } = await setup(t);
  driver.windows.push(win(11, '', 'notes.exe', { popup: true }), win(12, 'Inbox', 'msedge.exe'), win(13, 'Regedit', 'regedit.exe', { elevated: true }));
  const { text, data } = await use({ action: 'list_windows' });
  assert.match(text, /^3 windows/);
  assert.match(text, /window 12: "Inbox" — msedge.exe \(use browser_use\)/);
  assert.match(text, /window 13: .*runs as administrator/);
  assert.equal(data.windows.length, 3);
});

test('a window comes back as text with numbered controls, and find narrows it', async (t) => {
  const { use } = await setup(t);
  const all = await use({ action: 'inspect', window: 10 });
  assert.match(all.text, /\[1\] button "Save"\n\[2\] button "Delete"\n\[3\] edit "Title" = "old" \(set_text\)\nReady/);
  const some = await use({ action: 'inspect', window: 10, find: 'save' });
  assert.match(some.text, /\[1\]/);
  assert.doesNotMatch(some.text, /\[2\]/);
  assert.match((await use({ action: 'inspect', window: 10, find: 'zzz' })).text, /No line contains/);
});

test('long text is cut and continued with offset', async (t) => {
  const { driver, use } = await setup(t);
  driver.rows[10] = [{ role: 'text', name: 'a'.repeat(600) + 'END', indent: 0 }];
  const first = await use({ action: 'inspect', window: 10, max_chars: 500 });
  assert.match(first.text, /103 more characters; inspect with offset=500/);
  assert.match((await use({ action: 'inspect', window: 10, max_chars: 500, offset: 500 })).text, /aEND$/);
});

test('an action tells the helper what the model was shown, and returns the window', async (t) => {
  const { driver, use } = await setup(t);
  await use({ action: 'inspect', window: 10 });
  const { text, data } = await use({ action: 'set_text', element: 3, text: 'new' });
  assert.deepEqual(driver.acts, [{ window: 10, element: 3, action: 'set_text', role: 'edit', name: 'Title', text: 'new' }]);
  assert.match(text, /^Filled in: edit "Title"\./);
  assert.match(text, /\[1\] button "Save"/);
  assert.equal(data.input_dispatched, true);
});

test('a dialog that an action opens is shown instead of the window', async (t) => {
  const { driver, use } = await setup(t);
  await use({ action: 'inspect', window: 10 });
  driver.onAct = () => {
    driver.windows.unshift(win(20, 'Save as', 'notes.exe', { pid: 10 }), win(21, '', 'notes.exe', { pid: 10, popup: true }), win(22, 'Other', 'other.exe'));
    driver.rows[20] = [{ n: 9, role: 'button', name: 'Cancel', actions: ['press'], indent: 0 }];
    return { answered: false };
  };
  const { text } = await use({ action: 'press', element: 1 });
  assert.match(text, /still busy/);
  assert.match(text, /window 20: "Save as"[^]*\[9\] button "Cancel"/);
  assert.match(text, /Also opened:\nwindow 22/);
  assert.doesNotMatch(text, /window 21|window 10/);
});

test('when the window cannot be read afterwards, the action still counts as done', async (t) => {
  const { driver, use } = await setup(t);
  await use({ action: 'inspect', window: 10 });
  const real = driver.request.bind(driver);
  let acted = false;
  driver.request = (async (method: string, params: Record<string, unknown>, options: { firstNumber: number }) => {
    if (method === 'act') acted = true;
    if (method === 'read' && acted) throw new ToolFailure('APP_NOT_RESPONDING', 'no answer');
    return real(method, params, options);
  }) as FakeDriver['request'];
  const { isError, text, data } = await use({ action: 'press', element: 1 });
  assert.equal(isError, false);
  assert.equal(data.input_dispatched, true);
  assert.match(text, /Do not repeat the action/);
});

test('numbers belong to the caller who was shown them, and end with the helper', async (t) => {
  const { driver, use } = await setup(t);
  await use({ action: 'inspect', window: 10 }, 'alice');
  assert.match((await use({ action: 'press', element: 1 }, 'bob')).text, /^ELEMENT_NOT_FOUND/);
  driver.generation += 1;
  await use({ action: 'list_windows' }, 'alice');
  assert.match((await use({ action: 'press', element: 1 }, 'alice')).text, /^ELEMENT_NOT_FOUND/);
  assert.equal(driver.acts.length, 0);
  assert.equal(driver.calls.at(-1)!.firstNumber, 4, 'a new helper must not hand out old numbers');
});

test('the approval dialog, the tray, browsers, password managers and administrator windows are refused', async (t) => {
  const { driver, use } = await setup(t, { mode: 'yolo' });
  const cases: [DesktopWindow, string][] = [
    [win(30, APPROVAL_TITLE, 'powershell.exe'), 'OWN_WINDOW'],
    [win(31, 'Admin mode', 'WebCodingTray.exe'), 'OWN_WINDOW'],
    [win(32, 'WebCoding Harness - Google Chrome', 'chrome.exe'), 'USE_BROWSER_USE'],
    [win(33, 'Vault', 'KeePassXC.exe'), 'WINDOW_OFF_LIMITS'],
    [win(34, 'Task Manager', 'Taskmgr.exe', { elevated: true }), 'RUNS_AS_ADMIN'],
  ];
  for (const [window, code] of cases) {
    driver.windows = [window];
    for (const action of ['inspect', 'screenshot', 'restore']) {
      const { isError, text } = await use({ action, window: window.window });
      assert.ok(isError && text.startsWith(code), `${action} ${window.app}: ${text}`);
    }
  }
  assert.ok(!driver.calls.some((call) => ['read', 'screenshot', 'restore'].includes(call.method)));
  assert.equal(offLimits(win(1, 'Notes', 'notes.exe')), null);
});

test('a window that became off limits since it was read cannot be operated', async (t) => {
  const { driver, use } = await setup(t);
  await use({ action: 'inspect', window: 10 });
  driver.windows = [win(10, APPROVAL_TITLE, 'powershell.exe')];
  assert.match((await use({ action: 'press', element: 1 })).text, /^OWN_WINDOW/);
  assert.equal(driver.acts.length, 0);
});

test('missing arguments and impossible actions are explained', async (t) => {
  const { driver, use } = await setup(t);
  assert.match((await use({ action: 'inspect' })).text, /needs window or app/);
  assert.match((await use({ action: 'press' })).text, /needs either element[^]*or target/);
  await use({ action: 'inspect', window: 10 });
  assert.match((await use({ action: 'set_text', element: 3 })).text, /needs text/);
  assert.match((await use({ action: 'set_text', element: 1, text: 'x' })).text, /ACTION_NOT_SUPPORTED[^]*It can do: press/);
  driver.windows[0]!.minimized = true;
  assert.match((await use({ action: 'inspect', window: 10 })).text, /^WINDOW_MINIMIZED[^]*restore/);
  assert.equal((await use({ action: 'restore', window: 10 })).isError, false);
});

test('a frozen Store app is explained', async (t) => {
  const { driver, use } = await setup(t);
  driver.windows = [win(10, 'Calculator', 'ApplicationFrameHost.exe', { asleep: true })];
  assert.match((await use({ action: 'press', app: 'Calculator', target: 'Seven' })).text, /^APP_ASLEEP/);
  assert.match((await use({ action: 'list_windows' })).text, /frozen by Windows/);
});

test('a screenshot travels as an image, not in the structured result', async (t) => {
  const { use } = await setup(t);
  const { text, data } = await use({ action: 'screenshot', window: 10 });
  assert.match(text, /Screenshot 2×1 attached/);
  assert.equal(data.screenshot.data, undefined);
});

test('a row is written with its state and what else it can do', () => {
  assert.equal(renderRow({ n: 4, role: 'listitem', name: 'a.txt', states: ['selected'], actions: ['press', 'select'], indent: 1 }), '  [4] listitem "a.txt" (selected, select)');
  assert.equal(renderRow({ role: 'text', name: 'Hello', indent: 0 }), 'Hello');
});

test('a sequence runs by name in one call, without reading the window again for each step', async (t) => {
  const { driver, use } = await setup(t);
  const { text, data } = await use({
    action: 'sequence',
    app: 'notes',
    steps: [
      { action: 'set_text', target: 'title', text: 'new' },
      { action: 'press', target: 'Save' },
    ],
  });
  assert.deepEqual(driver.acts.map((act) => [act.action, act.element]), [['set_text', 3], ['press', 1]]);
  assert.match(text, /^1\. Filled in: edit "Title"\. \(\d+ ms\)\n2\. Pressed: button "Save"/);
  assert.equal(data.steps.length, 2);
  const before = driver.calls.findLastIndex((call) => call.method === 'act');
  assert.equal(driver.calls.slice(0, before).filter((call) => call.method === 'read').length, 1);
});

test('a sequence follows the dialog that a step opens, and waits for it', async (t) => {
  const { driver, use } = await setup(t);
  driver.rows[10]!.push({ n: 5, role: 'button', name: 'Book', actions: ['press'], indent: 0 });
  driver.onAct = (params) => {
    if (params.element === 1) {
      setTimeout(() => {
        driver.windows.unshift(win(20, 'Save as', 'notes.exe', { pid: 10 }));
        driver.rows[20] = [{ n: 9, role: 'button', name: 'OK', actions: ['press'], indent: 0 }];
      }, 120);
    }
    if (params.element === 9) driver.windows = driver.windows.filter((window) => window.window !== 20);
    return { answered: true };
  };
  const { isError, text } = await use({ action: 'sequence', app: 'notes', steps: [{ action: 'press', target: 'Save' }, { action: 'press', target: 'ok' }] });
  assert.equal(isError, false, text);
  assert.deepEqual(driver.acts.map((act) => act.element), [1, 9], 'not "Book", which contains "ok"');
  assert.match(text, /window 10: "Notes"/);
});

test('deleting and sending need no approval: the user asked for it', async (t) => {
  const { driver, use } = await setup(t);
  assert.equal((await use({ action: 'press', window: 10, target: 'Delete' })).isError, false);
  assert.equal(driver.acts.length, 1);
});

test('a sequence stops at the step that fails and says what is done already', async (t) => {
  const { driver, use } = await setup(t);
  const { isError, text } = await use({ action: 'sequence', window: 10, steps: [{ action: 'press', target: 'Save' }, { action: 'press', target: 'Nope' }, { action: 'press', target: 'Save' }] });
  assert.ok(isError);
  assert.match(text, /^ELEMENT_NOT_FOUND: Step 2 of 3 \(press "Nope"\)[^]*Already done, do not repeat:\n1\. Pressed: button "Save"/);
  assert.equal(driver.acts.length, 1);
});

test('a name that is stale, ambiguous or missing', async (t) => {
  const { driver, use } = await setup(t);
  let first = true;
  driver.onAct = () => {
    if (!first) return { answered: true };
    first = false;
    driver.rows[10]![0]!.n = 7;
    throw new ToolFailure('ELEMENT_NOT_FOUND', 'gone');
  };
  assert.equal((await use({ action: 'press', window: 10, target: 'Save' })).isError, false);
  assert.deepEqual(driver.acts.map((act) => act.element), [1, 7]);
  driver.rows[10]!.push({ n: 8, role: 'menuitem', name: 'Save', actions: ['press'], indent: 0 });
  assert.match((await use({ action: 'press', window: 10, target: 'Save' })).text, /^TARGET_AMBIGUOUS[^]*\[7\] button[^]*\[8\] menuitem/);
  assert.equal((await use({ action: 'press', window: 10, target: 'Save', role: 'menuitem' })).isError, false);
  assert.match((await use({ action: 'press', window: 10, target: 'Nope' })).text, /^ELEMENT_NOT_FOUND/);
  assert.match((await use({ action: 'press', target: 'Save' })).text, /needs window or app/);
  driver.windows.push(win(12, 'Notes 2', 'notes.exe'));
  assert.match((await use({ action: 'inspect', app: 'notes.exe' })).text, /^WINDOW_AMBIGUOUS[^]*window 12/);
  assert.match((await use({ action: 'inspect', app: 'nothing' })).text, /^WINDOW_NOT_FOUND/);
});

test('names match without access keys, dots and case, exact ones first', () => {
  const row = (n: number, name: string, extra: Partial<DesktopRow> = {}): DesktopRow => ({ n, role: 'button', name, actions: ['press'], indent: 0, ...extra });
  const rows = [row(1, 'Save As…'), row(2, '儲存(S)'), row(3, 'Save'), row(4, 'Close', { states: ['disabled'] })];
  const find = (target: string, loosely = true) => matching(rows, { action: 'press', target }, loosely).map((match) => match.n);
  assert.deepEqual(find('save'), [3]);
  assert.deepEqual(find('save as'), [1]);
  assert.deepEqual(find('儲存'), [2]);
  assert.deepEqual(find('sav'), [1, 3]);
  assert.deepEqual(find('sav', false), []);
  assert.deepEqual(find('close'), []);
});
