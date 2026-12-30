import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { BrowserLink } from '../src/core/browser-hub.ts';
import { createCore } from '../src/core/core.ts';
import { createMcp } from '../src/mcp.ts';
import { post, rpcMessage, tempDir } from './helpers.ts';

type Answer = (request: Record<string, any>) => Record<string, unknown>;

/** A server with a fake browser that answers every job with `answer`, and the jobs it was sent. */
async function fixture(t: TestContext, answer: Answer | null) {
  const root = await tempDir(t);
  const core = await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null });
  const jobs: Record<string, any>[] = [];
  if (answer) {
    const link: BrowserLink = {
      pairingId: 'pairing-1',
      name: 'Fake browser',
      browser: 'chrome',
      extensionVersion: '0.3.0',
      send(message) {
        if (message.type !== 'job') return;
        const request = message.request as Record<string, any>;
        jobs.push(request);
        setImmediate(() => core.browsers.answer(link, message.id as string, answer(request)));
      },
      close() {},
    };
    core.browsers.attach(link);
  }
  const mcp = createMcp({ core, startedAt: new Date() });
  const call = async (args: object, owner?: string) => {
    const message = await rpcMessage(await post(mcp, 'tools/call', { name: 'browser_use', arguments: args }, owner ? { owner } : {}));
    assert.equal(message.error, undefined, JSON.stringify(message.error));
    const result = message.result;
    return {
      isError: result.isError === true,
      text: result.content.filter((block: any) => block.type === 'text').map((block: any) => block.text).join(''),
      images: result.content.filter((block: any) => block.type === 'image'),
      data: result.structuredContent,
    };
  };
  return { call, jobs };
}

const PAGE = {
  text: 'Tab 7 · Test\nhttps://example.test/\nViewport 1280×720 · scrolled 0 of 0 px\n\n# Test\n[1] button "Save"',
  total_chars: 20,
  offset: 0,
  next_offset: null,
};

test('arguments are checked before anything is sent to the browser', async (t) => {
  const { call, jobs } = await fixture(t, () => ({ ok: true, action: 'x' }));
  const refused = async (args: object, pattern: RegExp) => {
    const result = await call(args);
    assert.equal(result.data.error.code, 'INVALID_ARGUMENT', JSON.stringify(args));
    assert.match(result.data.error.message, pattern);
  };
  await refused({ action: 'click' }, /needs element, or x and y/);
  await refused({ action: 'click', element: 3, x: 1, y: 2 }, /not both/);
  await refused({ action: 'click', x: 1 }, /x and y go together/);
  await refused({ action: 'navigate' }, /needs url/);
  await refused({ action: 'navigate', url: 'javascript:alert(1)' }, /http/);
  await refused({ action: 'open_tab', url: 'file:///C:/secret.txt' }, /http/);
  await refused({ action: 'type_text', element: 2 }, /needs text/);
  await refused({ action: 'press_key' }, /needs key/);
  await refused({ action: 'select_option', element: 4 }, /needs option/);
  await refused({ action: 'claim_tab' }, /needs tab_id/);
  await refused({ action: 'drag', element: 1 }, /where to drop/);
  await refused({ action: 'wait_for' }, /needs the wait_for argument/);
  await refused({ action: 'wait_for', wait_for: { condition: 'element_visible' } }, /element or selector/);
  await refused({ action: 'wait_for', wait_for: { condition: 'text_appears' } }, /needs value/);
  await refused({ action: 'sequence' }, /needs steps/);
  await refused({ action: 'sequence', steps: [{ action: 'click', element: 3 }, { action: 'type_text' }] }, /Step 2.*needs text/);
  await refused({ action: 'click', element: 1, steps: [{ action: 'click', element: 3 }] }, /requires action=sequence/);
  assert.equal(jobs.length, 0);
});

test('a job carries the arguments and who is asking, and the page comes back as text', async (t) => {
  const { call, jobs } = await fixture(t, (request) => ({
    ok: true,
    action: request.action,
    message: 'Clicked [1] button "Save".',
    tab: { tab_id: 7, title: 'Test', url: 'https://example.test/', yours: 'opened', current: true },
    input_dispatched: true,
    wait: { condition: 'text_appears', met: true, elapsed_ms: 620, detail: '"Saved!"' },
    page: PAGE,
  }));
  const result = await call({ action: 'click', element: 1, wait_for: { condition: 'text_appears', value: 'Saved!' } }, 'client-a');
  assert.equal(result.isError, false);
  assert.equal(
    result.text,
    'Clicked [1] button "Save".\nwait_for text_appears ("Saved!"): met after 620 ms.\n\n' + PAGE.text,
  );
  assert.equal(result.data.ok, true);
  assert.equal(result.data.tab.tab_id, 7);

  const job = jobs[0]!;
  assert.equal(job.action, 'click');
  assert.equal(job.element, 1);
  assert.equal(job.observe, true);
  assert.deepEqual(job.wait_for, { condition: 'text_appears', value: 'Saved!' });
  assert.match(job.owner.key, /^[0-9a-f]{16}$/);
  assert.equal(job.owner.key.includes('client-a'), false, 'the client id itself is not sent');

  await call({ action: 'list_tabs' }, 'client-b');
  await call({ action: 'list_tabs' }, 'client-a');
  assert.notEqual(jobs[1]!.owner.key, job.owner.key, 'each client has its own tabs');
  assert.equal(jobs[2]!.owner.key, job.owner.key, 'the same client keeps its key');
  assert.equal(jobs[1]!.observe, false, 'listing tabs reads no page');
});

test('a wait that runs out is reported plainly, with a warning not to repeat the action', async (t) => {
  const { call } = await fixture(t, (request) => ({
    ok: true,
    action: request.action,
    message: 'Clicked [1] button "Save".',
    input_dispatched: true,
    wait: { condition: 'text_appears', met: false, elapsed_ms: 5000, detail: '"Saved!"' },
    page: PAGE,
  }));
  const result = await call({ action: 'click', element: 1, wait_for: { condition: 'text_appears', value: 'Saved!' } });
  assert.equal(result.isError, false);
  assert.match(result.text, /⚠ wait_for text_appears \("Saved!"\): NOT met after 5000 ms\. The action itself was done; do not repeat it/);
});

test('tab lists are rendered one tab per line', async (t) => {
  const { call } = await fixture(t, () => ({
    ok: true,
    action: 'list_tabs',
    tabs: [
      { tab_id: 1, title: 'Mail', url: 'https://mail.example/', yours: null, active: true },
      { tab_id: 2, title: 'Shop', url: 'https://shop.example/', yours: 'opened', current: true },
      { tab_id: 3, title: 'Docs', url: 'https://docs.example/', yours: null, in_use_by_other: true },
    ],
  }));
  const result = await call({ action: 'list_tabs' });
  assert.equal(
    result.text,
    [
      '3 tabs:',
      'tab_id 1 (in front): Mail — https://mail.example/',
      'tab_id 2 (current, yours): Shop — https://shop.example/',
      "tab_id 3 (another assistant's): Docs — https://docs.example/",
    ].join('\n'),
  );
});

test('a screenshot reaches the model as an image, and not as text in the structured result', async (t) => {
  const data = Buffer.from('fake jpeg').toString('base64');
  const { call } = await fixture(t, (request) => ({
    ok: true,
    action: request.action,
    screenshot: { mime_type: 'image/jpeg', width: 1280, height: 720, scale: 1.5, data },
    page: PAGE,
  }));
  const result = await call({ action: 'screenshot' });
  assert.deepEqual(result.images, [{ type: 'image', data, mimeType: 'image/jpeg' }]);
  assert.match(result.text, /^Screenshot 1280×720 attached\. One screenshot pixel is 1\.5 page pixels; give x\/y in screenshot pixels\./);
  assert.deepEqual(result.data.screenshot, { mime_type: 'image/jpeg', width: 1280, height: 720, scale: 1.5 });
});

test('a failure in the browser keeps its code and its advice', async (t) => {
  const { call } = await fixture(t, () => ({
    ok: false,
    error: 'ELEMENT_COVERED',
    message: 'Element 4 ([4] button "Buy") is covered by [9] button "Accept cookies".',
    recovery: 'Close or move what covers it (a dialog or banner?), or click by x/y from a screenshot.',
    details: { covered_by: '[9] button "Accept cookies"' },
    input_dispatched: false,
  }));
  const result = await call({ action: 'click', element: 4 });
  assert.equal(result.isError, true);
  assert.equal(result.data.status, 'failed');
  assert.equal(result.data.error.code, 'ELEMENT_COVERED');
  assert.equal(result.data.error.details.input_dispatched, false);
  assert.equal(result.data.error.details.covered_by, '[9] button "Accept cookies"');
  assert.equal(
    result.text,
    'ELEMENT_COVERED: Element 4 ([4] button "Buy") is covered by [9] button "Accept cookies".\n' +
      'Recovery: Close or move what covers it (a dialog or banner?), or click by x/y from a screenshot.',
  );
});

test('without a connected browser the model is told what the user has to do', async (t) => {
  const { call } = await fixture(t, null);
  const result = await call({ action: 'list_tabs' });
  assert.equal(result.data.error.code, 'BROWSER_NOT_CONNECTED');
  assert.match(result.text, /extension installed and paired/);
});
