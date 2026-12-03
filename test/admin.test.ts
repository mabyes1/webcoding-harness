import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createCore } from '../src/core/core.ts';
import { createMcp } from '../src/mcp.ts';
import { AdminBridge } from '../src/platform/windows-admin.ts';
import { adminTools } from '../src/tools/admin.ts';
import { callTool, tempDir } from './helpers.ts';

const run = promisify(execFile);
const WINDOWS = process.platform === 'win32';
const SOURCES = ['WebCodingAdmin.cs', 'QrCode.cs'].map((file) => path.resolve(import.meta.dirname, '..', 'scripts', 'windows', 'admin', file));

/** The helper, compiled the way the installer compiles it. Once per file, removed when the file's tests end. */
let compiled: Promise<string> | null = null;
let buildFolder: string | null = null;
after(() => (buildFolder ? rm(buildFolder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) : undefined));
function helperExe(_t: TestContext): Promise<string> {
  compiled ??= (async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'wch-admin-'));
    buildFolder = folder;
    const exe = path.join(folder, 'WebCodingAdmin.exe');
    const csc = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    await run(csc, ['/nologo', '/target:exe', '/optimize+', `/out:${exe}`, '/r:System.Web.Extensions.dll', '/r:System.Core.dll', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll', ...SOURCES]);
    return exe;
  })();
  return compiled;
}

function base32(text: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text.trim()) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** What an authenticator app shows now (RFC 6238), `offset` steps from now. */
function totp(secret: string, offset = 0): string {
  const step = Math.floor(Date.now() / 30_000) + offset;
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = createHmac('sha1', base32(secret)).update(counter).digest();
  const at = hash[hash.length - 1]! & 0x0f;
  return String((hash.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function fixture(t: TestContext) {
  const exe = await helperExe(t);
  const root = await tempDir(t);
  await mkdir(path.join(root, 'requests'), { recursive: true });
  const secret = (await run(exe, ['--new-secret', '--root', root])).stdout.trim();
  const bridge = new AdminBridge({ root, trigger: async () => void (await run(exe, ['--root', root])) });
  return { root, exe, secret, bridge };
}

test('Admin YOLO opens only with the current code, runs commands while open, and closes', { skip: !WINDOWS }, async (t) => {
  const { root, secret, bridge } = await fixture(t);
  assert.match(secret, /^[A-Z2-7]{32}$/, 'a 160-bit secret as an authenticator setup key');
  const first = await bridge.status();
  assert.deepEqual([first.open, first.expires_at, first.locked_until], [false, null, null], 'closed after install');
  await assert.rejects(bridge.exec('whoami', root, 10_000), { code: 'ADMIN_MODE_CLOSED' });

  const wrong = totp(secret) === '000000' ? '111111' : '000000';
  await assert.rejects(bridge.open(wrong, 5, 'test'), { code: 'ADMIN_CODE_WRONG' });

  const code = totp(secret);
  const opened = await bridge.open(code, 5, 'install a service');
  assert.equal(opened.open, true);
  const minutes = (Date.parse(opened.expires_at!) - Date.now()) / 60_000;
  assert.ok(minutes > 4 && minutes <= 5, `open for the minutes asked: ${minutes}`);
  await assert.rejects(bridge.open(code, 5, 'again'), { code: 'ADMIN_CODE_WRONG' }, 'a code works once');

  const { exec } = await bridge.exec('Write-Output "你好"; [Console]::Error.WriteLine("warn"); exit 3', root, 20_000);
  assert.equal(exec.exit_code, 3);
  assert.equal(exec.stdout, '你好\n');
  assert.equal(exec.stderr, 'warn\n');
  assert.equal(exec.timed_out, false);

  const closed = await bridge.close();
  assert.equal(closed.open, false);
  await assert.rejects(bridge.exec('whoami', root, 10_000), { code: 'ADMIN_MODE_CLOSED' });

  const audit = await readFile(path.join(root, 'public', 'audit.log'), 'utf8');
  assert.match(audit, /open refused: wrong code/);
  assert.match(audit, /open for 5 min with a code; reason: install a service/);
  assert.match(audit, /exec in .*: Write-Output "你好"/);
  assert.match(audit, /close/);
  assert.equal((await bridge.publishedState())!.open, false);
});

test('without the helper installed, the state says so and requests explain how to install it', async (t) => {
  const bridge = new AdminBridge({ root: path.join(await tempDir(t), 'missing'), trigger: async () => undefined });
  assert.equal(bridge.cachedState(), null, 'nothing known before the first look');
  assert.deepEqual(await bridge.publishedState(), { installed: false, open: false, expires_at: null, locked_until: null });
  assert.equal(bridge.cachedState()!.installed, false);
  await assert.rejects(bridge.status(), (error: any) => error.code === 'ADMIN_NOT_INSTALLED' && /install-admin-yolo/.test(error.details.recovery));
});

test('five wrong codes lock it, even against the right code', { skip: !WINDOWS }, async (t) => {
  const { secret, bridge } = await fixture(t);
  const wrong = (n: number) => String((Number(totp(secret)) + 1 + n) % 1_000_000).padStart(6, '0');
  for (let attempt = 0; attempt < 5; attempt++) {
    // None of these may happen to be a neighbouring step's code; skip any that is.
    const guess = wrong(attempt);
    if ([totp(secret, -1), totp(secret), totp(secret, 1)].includes(guess)) continue;
    await assert.rejects(bridge.open(guess, 5, ''), { code: 'ADMIN_CODE_WRONG' });
  }
  const state = await bridge.status();
  assert.ok(state.locked_until && Date.parse(state.locked_until) > Date.now() + 14 * 60_000, 'locked for about 15 minutes');
  await assert.rejects(bridge.open(totp(secret), 5, ''), { code: 'ADMIN_LOCKED' });
});

test('a request the helper cannot trust is answered with an error, not acted on', { skip: !WINDOWS }, async (t) => {
  const { root, exe, secret, bridge } = await fixture(t);
  await bridge.open(totp(secret), 5, '');
  // The id inside does not match the file name.
  await writeFile(path.join(root, 'requests', 'abcdefgh1.json'), JSON.stringify({ id: 'other-id-1', kind: 'exec', cmd: 'New-Item marker.txt', cwd: root }));
  await run(exe, ['--root', root]);
  const answer = JSON.parse(await readFile(path.join(root, 'public', 'responses', 'abcdefgh1.json'), 'utf8'));
  assert.equal(answer.error, 'INVALID_REQUEST');
  await assert.rejects(readFile(path.join(root, 'marker.txt')), 'nothing ran');
});

test('the tools: open needs a code, and a command reports how it ended', { skip: !WINDOWS }, async (t) => {
  const { root, secret, bridge } = await fixture(t);
  const core = await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null });
  const mcp = createMcp({ core, startedAt: new Date(), extraTools: adminTools(bridge) });
  const noCode = await callTool(mcp, 'admin_mode', { action: 'open' });
  assert.equal(noCode.data.error.code, 'ADMIN_APPROVAL_UNAVAILABLE', 'without a status page there is nowhere to approve it');
  const closed = await callTool(mcp, 'exec_admin_command', { cmd: 'whoami', intent: 'check' });
  assert.equal(closed.data.error.code, 'ADMIN_MODE_CLOSED');
  const code = totp(secret);
  const opened = await callTool(mcp, 'admin_mode', { action: 'open', code, minutes: 2, reason: 'test' });
  assert.equal(opened.isError, false, opened.text);
  assert.match(opened.text, /^Admin YOLO is open until /);
  const logged = core.activity.since(0).events.find((event) => event.tool === 'admin_mode' && event.args.code !== undefined);
  assert.deepEqual(logged?.args, { action: 'open', code: '(hidden)', minutes: 2, reason: 'test' }, 'the activity log shows a code was given, not the code');
  const ran = await callTool(mcp, 'exec_admin_command', { cmd: 'Write-Output ok', intent: 'check' });
  assert.equal(ran.isError, false, ran.text);
  assert.match(ran.text, /^Status: exited \| exit code 0 \| \d+ ms \| as .+\nok\nAdmin YOLO is open until /);
  const status = await callTool(mcp, 'admin_mode', { action: 'close' });
  assert.equal(status.text, 'Admin YOLO is closed.');
});


/** OpenCV's QR reader, when this machine has Python with cv2; the QR test needs something independent to read the code. */
async function hasOpenCv(): Promise<boolean> {
  try {
    await run('python', ['-c', 'import cv2']);
    return true;
  } catch {
    return false;
  }
}

test('the setup QR code reads back as the otpauth link, at every size it may take', { skip: !WINDOWS }, async (t) => {
  if (!(await hasOpenCv())) return t.skip('needs Python with OpenCV (cv2) to read QR codes');
  const exe = await helperExe(t);
  const folder = await tempDir(t);
  const texts = [
    'otpauth://totp/WebCoding%20Harness:Admin%20YOLO?secret=ABCDEFGHIJKLMNOPQRSTUVWXYZ234567&issuer=WebCoding%20Harness&digits=6&period=30',
    'hi',
    '中文也可以',
    ...[30, 60, 90, 120, 160, 213].map((length) => 'x'.repeat(length)),
  ];
  for (const [index, text] of texts.entries()) {
    const image = path.join(folder, `qr${index}.png`);
    await run(exe, ['--qr-png', text, image]);
    const read = await run('python', ['-c', 'import cv2,sys; t,_,_=cv2.QRCodeDetector().detectAndDecode(cv2.imread(sys.argv[1])); sys.stdout.buffer.write(t.encode("utf-8"))', image]);
    assert.equal(read.stdout, text, `QR code ${index}`);
  }
});

test('an assistant asks, the owner approves by typing the code on the computer; the code never reaches the model', { skip: !WINDOWS }, async (t) => {
  const { createConsole } = await import('../src/console/server.ts');
  const { root, secret, bridge } = await fixture(t);
  const core = await createCore({ workspaces: [{ name: 'ws', path: root }], stateFile: null });
  core.help.reachable = true;
  const mcp = createMcp({ core, startedAt: new Date(), extraTools: adminTools(bridge) });
  const consoleApp = createConsole({ core, startedAt: new Date(), port: 8791, mcpUrl: '', publicMcpUrls: [], login: false, admin: bridge });
  const postConsole = (pathname: string, body: object) =>
    consoleApp.fetch(new Request(`http://127.0.0.1:8791${pathname}`, { method: 'POST', headers: { host: '127.0.0.1:8791', 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  const nextQuestion = async () => {
    for (let i = 0; i < 200 && core.help.pending().length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    return core.help.pending()[0]!;
  };

  const call = callTool(mcp, 'admin_mode', { action: 'open', minutes: 3, reason: 'install the printer driver' });
  const question = await nextQuestion();
  assert.equal(question.kind, 'admin_code');
  assert.equal(question.minutes, 3);
  assert.equal(question.request, 'install the printer driver');
  const right = totp(secret);
  const wrong = right === '000000' ? '111111' : '000000';
  const refused = await postConsole('/api/admin/code', { id: question.id, code: wrong, via: 'desktop' });
  assert.equal(refused.status, 400);
  assert.equal(((await refused.json()) as any).error, 'ADMIN_CODE_WRONG');
  assert.equal(core.help.pending().length, 1, 'a wrong code leaves the request open for another try');
  const accepted = await postConsole('/api/admin/code', { id: question.id, code: right, via: 'desktop' });
  assert.equal(accepted.status, 200);
  const result = await call;
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /^Admin YOLO is open until /);
  assert.ok(!JSON.stringify(result).includes(right), 'the code is nowhere in what the model gets');
  await bridge.close();

  const declined = callTool(mcp, 'admin_mode', { action: 'open', reason: 'again' });
  const second = await nextQuestion();
  await postConsole('/api/human-help', { id: second.id, outcome: 'skip', via: 'desktop' });
  assert.equal((await declined).data.error.code, 'ADMIN_NOT_APPROVED');
});