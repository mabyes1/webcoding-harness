// End-to-end check of browser_use with the real extension in a headless browser.
//
//   node test/e2e/browser-use.e2e.ts
//
// Needs Microsoft Edge, or a Chromium that allows --load-extension (branded
// Chrome does not), at WEBCODING_E2E_BROWSER or Edge's default path. Uses a
// throwaway profile and server; nothing touches the installed extension or the
// running WebCoding Harness. HEADED=1 shows the window; HEADED=minimized runs
// it in a real window that starts minimized.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createBrowserLink } from '../../src/console/browser-link.ts';
import { BrowserPairings } from '../../src/console/browser-pairing.ts';
import { createConsole } from '../../src/console/server.ts';
import { createCore } from '../../src/core/core.ts';
import { createMcp } from '../../src/mcp.ts';
import { post, rpcMessage } from '../helpers.ts';

const BROWSER =
  process.env.WEBCODING_E2E_BROWSER ?? 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const REPO = path.resolve(import.meta.dirname, '..', '..');

const FORM_PAGE = `<!doctype html><html><head><title>Form test</title>
<style>body{font:14px sans-serif;margin:8px} .row{margin:6px 0}</style></head><body>
<h1>Test form</h1>
<p>Some intro text with a <a href="/second">link to the second page</a>.</p>
<div class="row"><label>Name <input id="name" placeholder="Your name"></label></div>
<div class="row"><label for="email">Email</label> <input id="email" type="email"></div>
<div class="row"><label>Password <input id="pw" type="password"></label></div>
<div class="row"><label>Color <select id="color"><option value="r">Red</option><option value="g">Green</option><option value="b">Blue</option></select></label></div>
<div class="row"><label><input type="checkbox" id="agree"> I agree</label></div>
<div class="row"><button id="save" onclick="setTimeout(()=>{document.getElementById('status').textContent='Saved!'},600)">Save</button>
<button id="disabled" disabled>Cannot press</button></div>
<div id="status"></div>
<div class="row"><div contenteditable="true" id="editor" aria-label="Editor" style="border:1px solid #888;min-height:20px">old text</div></div>
<div class="row"><input id="keys" aria-label="Key field"></div>
<form class="row" onsubmit="event.preventDefault();document.getElementById('submitted').textContent='submitted '+this.q.value"><input name="q" aria-label="Search"></form>
<div id="submitted"></div>
<div class="row"><button id="hoverme" onmouseenter="this.textContent='hovered!'">Hover target</button></div>
<button onclick="setTimeout(()=>document.querySelector('#channel').hidden=false,80)">Show field</button>
<button onclick="setTimeout(()=>document.querySelector('#channel').hidden=true,80)">Hide field</button>
<div id="channel" hidden><input aria-label="請輸入頻道名稱" value="Example"></div>
<div id="scrollbox" style="height:100px;overflow:auto;border:1px solid"><div style="height:1000px"><a href="#top">inside box</a><p style="margin-top:900px">bottom of box</p></div></div>
<div id="drag" style="position:relative;height:120px;border:1px solid #888;margin-top:8px">
  <div id="handle" role="button" aria-label="Handle" style="position:absolute;left:0;top:40px;width:40px;height:40px;background:#08f"></div>
  <button id="dragtarget" style="position:absolute;left:300px;top:40px;width:80px;height:40px">Target</button>
</div>
<div id="dragout"></div>
<div draggable="true" role="button" id="dndsrc" style="width:80px;height:30px;background:#fa0">Drag me</div>
<div role="button" id="dnddst" style="width:200px;height:60px;border:2px dashed">Drop zone</div>
<div id="dndout"></div>
<div style="position:relative;margin-top:8px"><button id="covered">Covered button</button><div id="overlay" style="position:absolute;inset:0;background:rgba(0,0,0,.3)">overlay</div></div>
<open-widget></open-widget><closed-widget></closed-widget>
<div style="cursor:pointer;margin-top:8px" onclick="this.textContent='div clicked'" id="clickdiv">Clickable div</div>
<a href="/second" target="_blank" id="newtab">Open in new tab</a>
<iframe src="/second" title="Embedded" width="300" height="80"></iframe>
<div style="height:1500px"></div>
<p>Bottom of page</p>
<button id="fixed" style="position:fixed;right:20px;top:20px;width:100px;height:40px" onclick="this.textContent='fixed hit'">Fixed</button>
<script>
customElements.define('open-widget', class extends HTMLElement { constructor() { super(); const root = this.attachShadow({ mode: 'open' });
  root.innerHTML = '<button>Shadow button</button><span></span>'; root.querySelector('button').onclick = () => root.querySelector('span').textContent = 'shadow clicked'; } });
customElements.define('closed-widget', class extends HTMLElement { constructor() { super(); const root = this.attachShadow({ mode: 'closed' });
  root.innerHTML = '<p>closed shadow text</p>'; } });
const handle = document.getElementById('handle'); let start = null;
handle.addEventListener('pointerdown', (e) => { start = { x: e.clientX, left: handle.offsetLeft }; handle.setPointerCapture(e.pointerId); });
handle.addEventListener('pointermove', (e) => { if (start) handle.style.left = (start.left + e.clientX - start.x) + 'px'; });
handle.addEventListener('pointerup', () => { if (start) { document.getElementById('dragout').textContent = 'dropped at ' + handle.style.left; start = null; } });
const src = document.getElementById('dndsrc'), dst = document.getElementById('dnddst');
src.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'payload'));
dst.addEventListener('dragover', (e) => e.preventDefault());
dst.addEventListener('drop', (e) => { e.preventDefault(); document.getElementById('dndout').textContent = 'dropped ' + e.dataTransfer.getData('text/plain'); });
</script></body></html>`;

const LIVE_PAGE = `<!doctype html><title>Search</title>
<input aria-label="Query"><select aria-label="Region"><option>All</option><option>North</option></select>
<button id="search">Search</button><button id="more" disabled>More</button><div id="status"></div>
<button id="flash">Flash</button><button onclick="location.reload()">Refresh</button>
<button id="create">Create</button>
<script>
const statusBox=document.querySelector('#status'), more=document.querySelector('#more');
document.querySelector('#create').onclick=()=>setTimeout(()=>{
  const next=document.createElement('button');
  next.id='new-button';
  next.textContent='New action';
  next.onclick=()=>statusBox.textContent='Dynamic button clicked';
  document.querySelector('#create').after(next);
},60);
document.querySelector('#search').onclick=()=>{
  more.disabled=true;
  statusBox.textContent='Looking up…';
  setTimeout(()=>{
    statusBox.textContent=document.querySelector('input').value+' in '+document.querySelector('select').value;
    more.disabled=false;
  },120);
};
more.onclick=()=>statusBox.textContent+=' · page two';
document.querySelector('#flash').onclick=()=>{
  setTimeout(()=>{statusBox.textContent='Temporary notice'; setTimeout(()=>statusBox.textContent='Gone',70)},40);
};
</script>
${Array.from({length: 160}, (_, i) => `<p>Product ${i}, standard inventory listing with description and price</p>`).join('')}`;
const SECOND_PAGE = `<!doctype html><title>Second page</title><h1>Second</h1><p>Welcome to the second page.</p>`;
const USER_PAGE = `<!doctype html><title>User page</title><h1>The user's own tab</h1><button>User button</button>`;
const BIG_PAGE = `<!doctype html><title>Big page</title><h1>Many rows</h1><table>${Array.from(
  { length: 3000 },
  (_, i) => `<tr><td>Item ${i} </td><td><a href="#i${i}">Item ${i} link</a></td><td>Some description text for row ${i}</td><td><button>Edit ${i}</button></td></tr>`,
).join('')}</table>`;

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(check: () => T | Promise<T>, timeoutMs: number): Promise<T | null> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(200)) {
    const value = await check();
    if (value) return value;
  }
  return null;
}

// ---------- servers ----------

const site = createServer((request, response) => {
  const pages: Record<string, string> = {
    '/form': FORM_PAGE,
    '/live': LIVE_PAGE,
    '/second': SECOND_PAGE,
    '/user': USER_PAGE,
    '/big': BIG_PAGE,
    '/cross': crossPage(),
  };
  const body = pages[(request.url ?? '/').split('?')[0]!];
  response.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
  response.end(body ?? 'not found');
});
const sitePort = await listen(site);
const SITE = `http://127.0.0.1:${sitePort}`;
/** localhost is another site than 127.0.0.1, so following this link changes the page's process. */
function crossPage(): string {
  return `<!doctype html><title>Cross</title><h1>Cross</h1><p><a href="http://localhost:${sitePort}/second">go to localhost</a></p>`;
}

const temp = mkdtempSync(path.join(os.tmpdir(), 'wch-e2e-'));
const core = await createCore({ workspaces: [{ name: 'ws', path: temp }], stateFile: null });
const mcp = createMcp({ core, startedAt: new Date() });

const probe = createServer();
const consolePort = await listen(probe);
await new Promise((resolve) => probe.close(resolve));
const pairings = await BrowserPairings.open(null);
const link = createBrowserLink({ port: consolePort, hub: core.browsers, pairings });
const consoleServer = createServer(
  toNodeHandler(
    createConsole({ core, startedAt: new Date(), port: consolePort, mcpUrl: '', publicMcpUrls: [], login: false, pairings }),
  ),
);
consoleServer.on('upgrade', (request, socket, head) => link.handleUpgrade(request, socket, head));
await new Promise<void>((resolve) => consoleServer.listen(consolePort, '127.0.0.1', resolve));

// The real extension, pointed at the throwaway console.
const extension = path.join(temp, 'extension');
cpSync(process.env.WEBCODING_E2E_EXTENSION || path.join(REPO, 'extension'), extension, { recursive: true });
for (const file of ['background.js', 'panel.js']) {
  const target = path.join(extension, file);
  writeFileSync(target, readFileSync(target, 'utf8').replace('const DEFAULT_PORT = 8791;', `const DEFAULT_PORT = ${consolePort};`));
}
// Look for a new version every few seconds instead of every half minute, and without the quiet time.
for (const [file, from, to] of [
  ['background.js', 'periodInMinutes: 0.5', 'periodInMinutes: 0.05'],
  ['self-update.js', 'UPDATE_QUIET_MS = 120000', 'UPDATE_QUIET_MS = 3000'],
] as const) {
  const target = path.join(extension, file);
  const text = existsSync(target) ? readFileSync(target, 'utf8') : '';
  if (text.includes(from)) writeFileSync(target, text.replace(from, to));
}
const profile = path.join(temp, 'profile');
const browser = spawn(
  BROWSER,
  [
    ...(process.env.HEADED ? [] : ['--headless=new']),
    ...(process.env.HEADED === 'minimized' ? ['--start-minimized'] : []),
    `--user-data-dir=${profile}`,
    `--load-extension=${extension}`,
    `--disable-extensions-except=${extension}`,
    '--window-size=1280,800',
    '--no-first-run',
    '--no-default-browser-check',
    `${SITE}/user`,
  ],
  { stdio: 'ignore' },
);

// ---------- calling the tool ----------

interface Reply {
  isError: boolean;
  text: string;
  images: { data: string; mimeType: string }[];
  data: any;
}

async function use(args: object, owner = 'client-a'): Promise<Reply> {
  const message = await rpcMessage(await post(mcp, 'tools/call', { name: 'browser_use', arguments: args }, { owner }));
  assert.equal(message.error, undefined, JSON.stringify(message.error));
  const content = message.result.content as any[];
  return {
    isError: message.result.isError === true,
    text: content.filter((block) => block.type === 'text').map((block) => block.text).join(''),
    images: content.filter((block) => block.type === 'image'),
    data: message.result.structuredContent,
  };
}

function ok(reply: Reply): Reply {
  assert.equal(reply.isError, false, reply.text);
  return reply;
}

function failed(reply: Reply, code: string): Reply {
  assert.equal(reply.isError, true, `expected ${code}, got success:\n${reply.text.slice(0, 600)}`);
  assert.equal(reply.data.error.code, code, reply.text);
  return reply;
}

/** The number of the element whose line matches, e.g. `number(page, /textbox "Name"/)`. */
function number(text: string, pattern: RegExp): number {
  const line = text.split('\n').find((candidate) => /^\[\d+\] /.test(candidate) && pattern.test(candidate));
  assert.ok(line, `no element line matches ${pattern} in:\n${text}`);
  return Number(line.match(/^\[(\d+)\]/)![1]);
}

/** The element line that matches, e.g. `[2] textbox "Name" = "Ada"`. */
function lineOf(text: string, pattern: RegExp): string {
  return text.split('\n').find((candidate) => /^\[\d+\] /.test(candidate) && pattern.test(candidate)) ?? '';
}

// ---------- the steps ----------

const results: { step: string; ok: boolean; ms: number; note: string }[] = [];
async function step(name: string, work: () => Promise<string | void>): Promise<void> {
  const started = Date.now();
  try {
    const note = (await work()) ?? '';
    results.push({ step: name, ok: true, ms: Date.now() - started, note });
    console.log(`ok   ${name} (${Date.now() - started} ms) ${note}`);
  } catch (error) {
    const note = String((error as Error).message ?? error).split('\n').slice(0, 6).join(' | ');
    results.push({ step: name, ok: false, ms: Date.now() - started, note });
    console.log(`FAIL ${name}: ${note}`);
  }
}

let form = '';
let formTab = 0;

// Same background tab workload and actual MCP replies for old and new extensions.
// Exclude open/close and initial debugger attachment from the timed section.
async function benchmark(modes: string[]) {
  const samples: Record<string, { ms: number; bytes: number; calls: number }[]> = {};
  assert.ok(modes.every((mode) => ['full', 'delta', 'sequence'].includes(mode)));
  for (let i = 0; i < 6; i++) {
    for (const mode of i % 2 ? [...modes].reverse() : modes) {
      const opened = ok(await use({ action: 'open_tab', url: SITE + '/live' }));
      const query = number(opened.text, /textbox "Query"/);
      const more = number(opened.text, /button "More"/);
      const warm = ok(await use({ action: 'type_text', element: query, text: 'warmup' }));
      const actions = [
        { action: 'type_text', element: query, text: 'Keyboard' },
        { action: 'select_option', element: number(opened.text, /combobox "Region"/), option: 'North' },
        { action: 'click', element: number(opened.text, /button "Search"/), wait_for: { condition: 'element_enabled', element: more } },
        { action: 'click', element: more },
      ];
      const start = performance.now();
      let since = warm.data.page.revision;
      const answers: Reply[] = [];
      for (const action of mode === 'sequence' ? [{ action: 'sequence', steps: actions }] : actions) {
        const answer = ok(await use(mode === 'full' ? action : { ...action, since }));
        assert.notEqual(answer.data.wait?.met, false);
        since = answer.data.page.revision;
        answers.push(answer);
        if (mode !== 'full') assert.ok(answer.data.page.since, 'expected a delta');
        if (mode === 'sequence') assert.equal(answer.data.completed, true);
      }
      const ms = Math.round(performance.now() - start);
      assert.match(answers.at(-1)!.text, /Keyboard in North · page two/);
      const bytes = answers.reduce((sum, r) => sum + Buffer.byteLength(r.text), 0);
      (samples[mode] ??= []).push({ ms, bytes, calls: answers.length });
      ok(await use({ action: 'close_tab' }));
    }
  }
  for (const [mode, runs] of Object.entries(samples)) {
    const sorted = runs.map(r => r.ms).sort((a, b) => a - b);
    const median = (sorted[2]! + sorted[3]!) / 2;
    console.log(mode, median, 'ms median', JSON.stringify(runs));
  }
}

async function exerciseBrowser() {
  // The first input in a background tab that was never drawn: presses sent
  // before its first frame, or before the attach finished, used to vanish.
  await step('a link click on a fresh tab opens the page, also on another site', async () => {
    const cases = [
      ['/cross', /link "go to localhost"/, /^http:\/\/localhost:\d+\/second$/],
      ['/form', /link "link to the second page"/, /^http:\/\/127\.0\.0\.1:\d+\/second$/],
    ] as const;
    for (const [page, link, target] of cases) {
      const opened = ok(await use({ action: 'open_tab', url: `${SITE}${page}` }));
      const reply = ok(await use({ action: 'click', element: number(opened.text, link) }));
      assert.match(reply.data.tab.url, target, reply.text);
      assert.match(reply.text, /^# Second$/m);
      ok(await use({ action: 'close_tab' }));
    }
  });

  await step('live DOM, delta, short notice and sequence stop conditions', async () => {
    const opened = ok(await use({ action: 'open_tab', url: SITE + '/live' }));
    const query = number(opened.text, /textbox "Query"/);
    const flash = number(opened.text, /button "Flash"/);
    const refresh = number(opened.text, /button "Refresh"/);
    const more = number(opened.text, /button "More"/);
    const search = number(opened.text, /button "Search"/);
    const result = ok(await use({
      action: 'sequence', since: opened.data.page.revision,
      steps: [
        { action: 'type_text', element: query, text: 'Test' },
        { action: 'click', element: search, wait_for: { condition: 'element_enabled', element: more } },
        { action: 'click', element: more },
      ],
    }));
    assert.equal(result.data.completed, true);
    assert.equal(result.data.steps[1].wait.met, true);
    assert.equal(result.data.page.since, opened.data.page.revision);
    assert.ok(result.data.page.activity > 0);
    assert.match(result.text, /^\+ Test in All · page two$/m);
    assert.doesNotMatch(result.text, /Product 101/);
    const stale = ok(await use({ action: 'inspect', since: opened.data.page.revision }));
    assert.match(stale.text, /Product 101/);
    const dynamic = ok(await use({ action: 'sequence', steps: [
      { action: 'click', element: number(stale.text, /button "Create"/), wait_for: { condition: 'element_visible', selector: '#new-button' } },
      { action: 'click', selector: '#new-button' },
    ] }));
    assert.match(dynamic.text, /^Dynamic button clicked$/m);
    failed(await use({ action: 'sequence', steps: [{ action: 'click', selector: 'button' }] }), 'SELECTOR_NOT_FOUND');
    const notice = ok(await use({
      action: 'click', element: flash, wait_for: { condition: 'text_appears', value: 'Temporary notice', timeout_ms: 1500 },
    }));
    assert.equal(notice.data.wait.met, true);
    const timeout = ok(await use({
      action: 'sequence', steps: [
        { action: 'wait_for', wait_for: { condition: 'text_appears', value: 'missing', timeout_ms: 180 } },
        { action: 'type_text', element: query, text: 'must not run' },
      ],
    }));
    assert.equal(timeout.data.completed, false);
    assert.equal(timeout.data.steps.length, 1);
    assert.doesNotMatch(timeout.text, /must not run/);
    failed(await use({ action: 'sequence', steps: [
      { action: 'click', element: refresh }, { action: 'type_text', element: query, text: 'must not run' },
    ] }), 'PAGE_CHANGED');
    const after = ok(await use({ action: 'inspect', since: timeout.data.page.revision }));
    assert.doesNotMatch(after.text, /must not run/);
    assert.equal(after.data.page.since, undefined);
    ok(await use({ action: 'close_tab' }));
    return 'dynamic target clicked; reload and timeout stopped later steps';
  });

  await step('open_tab loads the page and reads it as text', async () => {
    const reply = ok(await use({ action: 'open_tab', url: `${SITE}/form` }));
    form = reply.text;
    formTab = reply.data.tab.tab_id;
    assert.equal(reply.data.tab.yours, 'opened');
    assert.match(form, /^# Test form$/m);
    assert.match(form, /\[\d+\] link "link to the second page" → \/second/);
    assert.match(form, /\[\d+\] textbox "Name" placeholder "Your name"/);
    assert.match(form, /\[\d+\] combobox "Color" = "Red" options: "Red", "Green", "Blue"/);
    assert.match(form, /\[\d+\] checkbox "I agree" \(unchecked\)/);
    assert.match(form, /\[\d+\] button "Cannot press" \(disabled\)/);
    assert.match(form, /\[\d+\] password "Password" \(empty\)/);
    assert.match(form, /\[\d+\] clickable "Clickable div"/);
    assert.match(form, /\[\d+\] button "Shadow button"/);
    assert.match(form, /closed shadow text/);
    assert.match(form, /\[frame "Embedded" from 127\.0\.0\.1:\d+: not readable here/);
    return `${reply.data.page.total_chars} characters`;
  });

  await step('type_text replaces, then appends', async () => {
    const name = number(form, /textbox "Name"/);
    let reply = ok(await use({ action: 'type_text', element: name, text: 'Ada' }));
    assert.match(reply.data.message, /it now holds "Ada"/);
    reply = ok(await use({ action: 'type_text', element: name, text: ' Lovelace', replace: false }));
    assert.match(reply.data.message, /it now holds "Ada Lovelace"/);
    assert.match(lineOf(reply.text, /textbox "Name"/), /= "Ada Lovelace"/);
    return reply.data.message;
  });

  await step('text waits follow the accessible name of a populated textbox', async () => {
    const value = '請輸入頻道名稱';
    const shown = ok(await use({ action: 'sequence', steps: [
      { action: 'click', element: number(form, /button "Show field"/), wait_for: { condition: 'text_appears', value, timeout_ms: 1200 } },
    ] }));
    assert.match(shown.text, /textbox "請輸入頻道名稱" = "Example"/);
    assert.equal(shown.data.completed, true, shown.text);
    const hidden = ok(await use({
      action: 'click', element: number(form, /button "Hide field"/), wait_for: { condition: 'text_disappears', value, timeout_ms: 1200 },
    }));
    assert.equal(hidden.data.wait.met, true, hidden.text);
    assert.doesNotMatch(hidden.data.page.text, /請輸入頻道名稱/);
    return `appeared in ${shown.data.steps[0].wait.elapsed_ms} ms, disappeared in ${hidden.data.wait.elapsed_ms} ms`;
  });

  await step('a password field is refused', async () => {
    const reply = failed(await use({ action: 'type_text', element: number(form, /password "Password"/), text: 'x' }), 'PASSWORD_FIELD');
    return reply.data.error.message;
  });

  await step('select_option by visible text', async () => {
    const reply = ok(await use({ action: 'select_option', element: number(form, /combobox "Color"/), option: 'Blue' }));
    assert.match(lineOf(reply.text, /combobox "Color"/), /= "Blue"/);
    failed(await use({ action: 'select_option', element: number(form, /combobox "Color"/), option: 'Purple' }), 'OPTION_NOT_FOUND');
    return reply.data.message;
  });

  await step('click a checkbox', async () => {
    const reply = ok(await use({ action: 'click', element: number(form, /checkbox "I agree"/) }));
    assert.match(lineOf(reply.text, /checkbox "I agree"/), /\(checked/);
  });

  await step('click Save and wait for "Saved!"', async () => {
    const reply = ok(
      await use({ action: 'click', element: number(form, /button "Save"/), wait_for: { condition: 'text_appears', value: 'Saved!' } }),
    );
    assert.equal(reply.data.wait.met, true);
    assert.ok(reply.data.wait.elapsed_ms >= 300, `waited only ${reply.data.wait.elapsed_ms} ms`);
    assert.equal(reply.data.input_dispatched, true);
    assert.match(reply.text, /^Saved!$/m);
    return `met after ${reply.data.wait.elapsed_ms} ms`;
  });

  await step('a disabled button and a covered button are refused', async () => {
    failed(await use({ action: 'click', element: number(form, /button "Cannot press"/) }), 'ELEMENT_DISABLED');
    const reply = failed(await use({ action: 'click', element: number(form, /button "Covered button"/) }), 'ELEMENT_COVERED');
    assert.equal(reply.data.error.details.input_dispatched, false);
    return reply.data.error.message;
  });

  await step('type into a contenteditable editor', async () => {
    const reply = ok(await use({ action: 'type_text', element: number(form, /textbox "Editor"/), text: 'new text' }));
    assert.match(lineOf(reply.text, /textbox "Editor"/), /= "new text"/);
  });

  await step('press_key: Control+A selects, Enter submits', async () => {
    const keys = number(form, /textbox "Key field"/);
    ok(await use({ action: 'type_text', element: keys, text: 'abc' }));
    ok(await use({ action: 'press_key', element: keys, key: 'Control+A' }));
    let reply = ok(await use({ action: 'type_text', text: 'X', replace: false }));
    assert.match(lineOf(reply.text, /textbox "Key field"/), /= "X"/, 'Control+A did not select the text');
    const search = number(form, /textbox "Search"/);
    ok(await use({ action: 'type_text', element: search, text: 'hello' }));
    reply = ok(await use({ action: 'press_key', key: 'Enter' }));
    assert.match(reply.text, /^submitted hello$/m);
  });

  await step('hover', async () => {
    const reply = ok(await use({ action: 'hover', element: number(form, /button "Hover target"/) }));
    assert.match(reply.text, /button "hovered!"/);
  });

  await step('scroll a box, then the page', async () => {
    let reply = ok(await use({ action: 'scroll', element: number(form, /link "inside box"/), scroll_y: 300 }));
    assert.match(reply.data.message, /^Scrolled \[\d+\] div .* to 300 of \d+ px\.$/);
    reply = ok(await use({ action: 'scroll' }));
    assert.match(reply.data.message, /^Scrolled the page to \d+ of \d+ px\.$/);
    return reply.data.message;
  });

  await step('drag with pointer events', async () => {
    const reply = ok(await use({ action: 'drag', element: number(form, /button "Handle"/), to_element: number(form, /button "Target"/) }));
    const moved = Number(reply.text.match(/^dropped at (\d+)px$/m)?.[1]);
    assert.ok(moved > 250, `handle moved to ${moved}px:\n${lineOf(reply.text, /dropped/)}`);
    return `dropped at ${moved}px`;
  });

  await step('drag and drop (HTML)', async () => {
    const reply = ok(await use({ action: 'drag', element: number(form, /button "Drag me"/), to_element: number(form, /button "Drop zone"/) }));
    assert.match(reply.text, /^dropped payload$/m);
  });

  await step('click inside a shadow root, and a hand-cursor div', async () => {
    let reply = ok(await use({ action: 'click', element: number(form, /button "Shadow button"/) }));
    assert.match(reply.text, /shadow clicked/);
    reply = ok(await use({ action: 'click', element: number(form, /clickable "Clickable div"/) }));
    assert.match(reply.text, /div clicked/);
  });

  await step('screenshot, then click by its pixels', async () => {
    const reply = ok(await use({ action: 'screenshot' }));
    assert.equal(reply.images.length, 1);
    assert.equal(reply.images[0]!.mimeType, 'image/jpeg');
    const { width, height, scale } = reply.data.screenshot;
    assert.ok(width > 0 && width <= 1280 && height > 0, `${width}×${height}`);
    assert.equal(reply.data.screenshot.data, undefined, 'image data stays out of the structured result');
    const viewport = reply.text.match(/Viewport (\d+)×(\d+)/)!;
    const cssX = Number(viewport[1]) - 70;
    const click = ok(await use({ action: 'click', x: Math.round(cssX / scale), y: Math.round(40 / scale) }));
    assert.match(click.text, /button "fixed hit"/);
    return `${width}×${height}, scale ${scale}, ${Math.round(reply.images[0]!.data.length * 0.75 / 1024)} KB`;
  });

  await step('find, viewport_only and offset narrow the text', async () => {
    let reply = ok(await use({ action: 'inspect', find: 'button' }));
    const body = reply.text.split('\n\n').slice(1).join('\n\n');
    assert.ok(body.split('\n').every((line) => /button/i.test(line)), body);
    reply = ok(await use({ action: 'inspect', max_chars: 500 }));
    const next = reply.data.page.next_offset;
    assert.ok(next > 0, 'the text was not cut');
    reply = ok(await use({ action: 'inspect', max_chars: 500, offset: next }));
    assert.match(reply.text, new RegExp(`… \\(from character ${next}\\)`));
    reply = ok(await use({ action: 'inspect', viewport_only: true }));
    assert.ok(reply.data.page.total_chars < form.length, 'viewport_only did not shrink the text');
  });

  await step('a link that opens a new tab hands that tab over', async () => {
    const reply = ok(await use({ action: 'click', element: number(form, /link "Open in new tab"/) }));
    const opened = Number(reply.data.message.match(/new tab (\d+)/)?.[1]);
    assert.ok(opened, reply.data.message);
    const tabs = ok(await use({ action: 'list_tabs' }));
    const row = tabs.data.tabs.find((tab: any) => tab.tab_id === opened);
    assert.equal(row?.yours, 'opened');
    assert.notEqual(row?.active, true, 'the new tab took the front from the user');
    ok(await use({ action: 'close_tab', tab_id: opened }));
    // A tab that is gone (here closed already; the user may close one too) is closed, not "someone else's".
    assert.match(ok(await use({ action: 'close_tab', tab_id: opened })).text, /already closed/);
    failed(await use({ action: 'show_tab', tab_id: opened }), 'TAB_NOT_FOUND');
    return reply.data.message;
  });

  await step('navigate, back, forward, reload', async () => {
    let reply = ok(await use({ action: 'navigate', url: `${SITE}/second` }));
    assert.match(reply.text, /Welcome to the second page/);
    reply = ok(await use({ action: 'back' }));
    assert.match(reply.text, /^# Test form$/m);
    reply = ok(await use({ action: 'forward' }));
    assert.match(reply.text, /Welcome to the second page/);
    reply = ok(await use({ action: 'reload', wait_for: { condition: 'url_contains', value: '/second' } }));
    assert.equal(reply.data.wait.met, true);
  });

  await step('a very large page is read in bounded time and size', async () => {
    const started = Date.now();
    const reply = ok(await use({ action: 'navigate', url: `${SITE}/big` }));
    const ms = Date.now() - started;
    assert.ok(ms < 8000, `took ${ms} ms`);
    assert.ok(reply.text.length < 17_000, `${reply.text.length} characters`);
    assert.ok(reply.data.page.total_chars > 100_000, `only ${reply.data.page.total_chars} characters in all`);
    const found = ok(await use({ action: 'inspect', find: 'Item 2999 ' }));
    assert.match(found.text, /\[\d+\] link "Item 2999 link"/);
    ok(await use({ action: 'back' }));
    return `${ms} ms, ${reply.data.page.total_chars} characters in all`;
  });

  await step('a blank tab and a site that does not load', async () => {
    const blank = ok(await use({ action: 'open_tab' }));
    assert.match(blank.text, /\(blank page\)/);
    const down = ok(await use({ action: 'navigate', url: 'http://127.0.0.1:1/' }));
    assert.match(down.text, /did not load/);
    ok(await use({ action: 'close_tab' }));
    ok(await use({ action: 'select_tab', tab_id: formTab }));
    return lineOf(down.text, /./) || down.text.split('\n').at(-1);
  });

  await step('an element from a page that is gone', async () => {
    ok(await use({ action: 'navigate', url: `${SITE}/second` }));
    const reply = failed(await use({ action: 'click', element: number(form, /button "Save"/) }), 'ELEMENT_NOT_FOUND');
    return reply.data.error.message;
  });

  await step('wait_for that runs out', async () => {
    const reply = ok(await use({ action: 'wait_for', wait_for: { condition: 'text_appears', value: 'never there', timeout_ms: 300 } }));
    assert.equal(reply.data.wait.met, false);
    assert.match(reply.text, /NOT met after \d+ ms/);
  });

  await step("tabs stay with their assistant; the user's tab is only lent", async () => {
    failed(await use({ action: 'select_tab', tab_id: formTab }, 'client-b'), 'TAB_NOT_YOURS');
    failed(await use({ action: 'claim_tab', tab_id: formTab }, 'client-b'), 'TAB_IN_USE');
    failed(await use({ action: 'inspect' }, 'client-b'), 'NO_TAB');
    const tabs = ok(await use({ action: 'list_tabs' }, 'client-b'));
    const userTab = tabs.data.tabs.find((tab: any) => tab.url.endsWith('/user'));
    assert.ok(userTab, tabs.text);
    assert.equal(tabs.data.tabs.find((tab: any) => tab.tab_id === formTab)?.in_use_by_other, true);
    const claimed = ok(await use({ action: 'claim_tab', tab_id: userTab.tab_id }, 'client-b'));
    assert.match(claimed.text, /\[\d+\] button "User button"/);
    failed(await use({ action: 'close_tab' }, 'client-b'), 'USER_TAB');
    ok(await use({ action: 'release_tab' }, 'client-b'));
    failed(await use({ action: 'inspect', tab_id: userTab.tab_id }, 'client-b'), 'TAB_NOT_YOURS');
    ok(await use({ action: 'close_tab', tab_id: formTab }));
    const after = ok(await use({ action: 'list_tabs' }));
    assert.ok(!after.data.tabs.some((tab: any) => tab.tab_id === formTab), 'the tab was not closed');
    assert.ok(after.data.tabs.some((tab: any) => tab.tab_id === userTab.tab_id), "the user's tab was closed");
  });
}

try {
  await step('extension asks to pair, and is allowed', async () => {
    const request = await until(() => pairings.pending()[0], 60_000);
    assert.ok(request, 'no pairing request within 60 s');
    const answer = await fetch(`http://127.0.0.1:${consolePort}/api/browser/pairing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: request.id, approve: true }),
    });
    assert.equal(answer.status, 200);
    assert.ok(await until(() => core.browsers.list()[0], 10_000), 'not connected after approval');
    return request.name;
  });

  await step('capabilities', async () => {
    const reply = ok(await use({ action: 'capabilities' }));
    assert.ok(reply.data.actions.includes('drag'));
    return reply.text.split('. Actions:')[0];
  });

  if (process.env.BROWSER_BENCH) {
    await step('dynamic search benchmark', () => benchmark(process.env.BROWSER_BENCH!.split(',')));
  } else {
    await exerciseBrowser();
    await step('a new version in the folder is loaded once the browser is quiet, still paired', async () => {
      const manifest = path.join(extension, 'manifest.json');
      const old = core.browsers.list()[0]!;
      const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
      assert.equal(old.extension_version, version);
      // While the assistant keeps working, nothing is reloaded.
      writeFileSync(manifest, readFileSync(manifest, 'utf8').replace(`"${version}"`, '"99.0.0"'));
      for (let i = 0; i < 6; i++) {
        ok(await use({ action: 'list_tabs' }));
        await sleep(1500);
      }
      assert.equal(core.browsers.list()[0]?.connected_at, old.connected_at, 'reloaded during work');
      const updated = await until(() => core.browsers.list().find((browser) => browser.extension_version === '99.0.0'), 25_000);
      assert.ok(updated, 'the new version was not loaded');
      assert.equal(updated.pairing_id, old.pairing_id);
      assert.deepEqual(pairings.pending(), []);
      ok(await use({ action: 'capabilities' }));
      const since = updated.connected_at;
      await sleep(8000);
      assert.equal(core.browsers.list()[0]?.connected_at, since, 'reloaded again without a new version');
    });
  }
} finally {
  link.close();
  consoleServer.closeAllConnections();
  consoleServer.close();
  site.closeAllConnections();
  site.close();
  browser.kill();
  // Edge hands work to processes outside its own tree; end every one that uses this profile.
  if (process.platform === 'win32') {
    spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `Get-CimInstance Win32_Process -Filter "Name='${path.basename(BROWSER)}'" | Where-Object { $_.CommandLine -like '*${profile}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      ],
      { stdio: 'ignore' },
    );
  }
  await sleep(500);
  rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}

const failures = results.filter((result) => !result.ok);
console.log(`\n${results.length - failures.length} of ${results.length} steps passed.`);
process.exit(failures.length ? 1 : 0);
